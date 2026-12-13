import mongoose from 'mongoose'
import ServicoModel from './servico.model.js'
import ConvenioModel from '../convenio/convenio.model.js'
import UserModel from '../user/user.model.js'
import { ehBrasil } from '../shared/utils/pais.js'
import { createServicoDTO, updateServicoDTO } from './servico.dto.js'
import AppError from '../../errors/AppError.js'

const CAMPOS_DE_PRECO = ['atendimentos', 'preco', 'precoCartao', 'comissao', 'comissaoTipo', 'tabelaConvenios']

function validarRegra({ preco, comissao, comissaoTipo }, onde) {
    const valorPreco = Number(preco)
    const valorComissao = Number(comissao)
    if (preco === '' || preco === null || !Number.isFinite(valorPreco) || valorPreco < 0) {
        throw new AppError(`Informe um preço válido ${onde}`, 400)
    }
    if (!['valor', 'percentual'].includes(comissaoTipo)) {
        throw new AppError(`Escolha se o repasse ${onde} é em reais ou em percentual`, 400)
    }
    if (!Number.isFinite(valorComissao) || valorComissao < 0) {
        throw new AppError(`Informe um repasse válido (zero ou mais) ${onde}`, 400)
    }
    if (comissaoTipo === 'percentual' && valorComissao > 100) {
        throw new AppError(`O repasse ${onde} não pode passar de 100%`, 400)
    }
    if (comissaoTipo === 'valor' && valorComissao > valorPreco) {
        throw new AppError(`O repasse ${onde} não pode ser maior que o preço`, 400)
    }
}

// Regra padrão e a de cada convênio da tabela (convênio desta clínica, sem repetir).
async function validarPrecos(servico, tenantId) {
    const atendimentos = Number(servico.atendimentos ?? 1)
    if (!Number.isInteger(atendimentos) || atendimentos < 1 || atendimentos > 100) {
        throw new AppError('Informe o número de atendimentos (de 1 a 100)', 400)
    }
    if (servico.precoCartao !== null && servico.precoCartao !== undefined) {
        const cartao = Number(servico.precoCartao)
        if (!Number.isFinite(cartao) || cartao < 0) {
            throw new AppError('Informe um preço no cartão válido, ou deixe em branco para usar o mesmo preço', 400)
        }
    }
    if (servico.preco === '' || servico.preco === null || !Number.isFinite(Number(servico.preco)) || Number(servico.preco) < 0) {
        throw new AppError('Informe um preço válido da regra padrão', 400)
    }
    // No pacote, o repasse em reais é por sessão: compara com o valor de cada sessão.
    validarRegra({ ...servico, preco: Number(servico.preco) / atendimentos }, 'da regra padrão')

    const tabela = servico.tabelaConvenios ?? []
    const ids = tabela.map((linha) => String(linha.convenioId))
    if (ids.some((id) => !mongoose.isValidObjectId(id))) {
        throw new AppError('Escolha o convênio de cada linha da tabela de preços', 400)
    }
    if (new Set(ids).size !== ids.length) {
        throw new AppError('Cada convênio só pode aparecer uma vez na tabela de preços do serviço', 400)
    }

    const convenios = ids.length ? await ConvenioModel.find({ _id: { $in: ids }, tenantId }, 'nome') : []
    if (convenios.length !== ids.length) {
        throw new AppError('Convênio não encontrado nesta clínica', 400)
    }
    const nomes = new Map(convenios.map((c) => [String(c._id), c.nome]))
    for (const linha of tabela) {
        validarRegra(linha, `de ${nomes.get(String(linha.convenioId))}`)
    }
}

// Serviços padrão do sistema: um para cada avaliação, já cadastrado em toda clínica (a NR-01 só no Brasil).
// A clínica só ajusta o preço e o repasse.
const SERVICOS_PADRAO = [
    { modulo: 'neuropsicologica', nome: 'Avaliação neuropsicológica', soBrasil: false },
    { modulo: 'nr01', nome: 'Avaliação NR-01 (riscos psicossociais)', soBrasil: true },
]

// Cria o que faltar. Se a clínica já tem um serviço com o mesmo nome, ele vira o padrão (em vez de repetir).
async function garantirServicosPadrao(tenantId) {
    const existentes = await ServicoModel.find({ tenantId, modulo: { $ne: null } }, 'modulo').lean()
    let faltando = SERVICOS_PADRAO.filter((p) => !existentes.some((s) => s.modulo === p.modulo))
    if (!faltando.length) return
    if (faltando.some((p) => p.soBrasil)) {
        const dono = await UserModel.findById(tenantId, 'pais').lean()
        if (!ehBrasil(dono?.pais ?? 'BR')) faltando = faltando.filter((p) => !p.soBrasil)
    }
    for (const padrao of faltando) {
        const mesmoNome = await ServicoModel.findOne({ tenantId, nome: padrao.nome, modulo: null })
            .collation({ locale: 'pt', strength: 1 })
        if (mesmoNome) {
            mesmoNome.modulo = padrao.modulo
            await mesmoNome.save()
            continue
        }
        try {
            await ServicoModel.create({ nome: padrao.nome, preco: 0, comissao: 0, comissaoTipo: 'percentual', modulo: padrao.modulo, tenantId })
        } catch (error) {
            // Duas telas abrindo juntas: a outra já criou.
            if (error.code !== 11000) throw error
        }
    }
}

export const ServicoService = {
    // Em ordem alfabética, ignorando acento e maiúscula ("Ácido" fica junto do "A").
    async findAll(tenantId) {
        await garantirServicosPadrao(tenantId)
        return await ServicoModel.find({ tenantId }).collation({ locale: 'pt', strength: 1 }).sort({ nome: 1 })
    },

    async findById(id, tenantId) {
        const servico = await ServicoModel.findOne({ _id: id, tenantId })
        if (!servico) {
            throw new AppError('Serviço não encontrado', 404)
        }
        return servico
    },

    async createServico(body, tenantId) {
        const servicoDTO = createServicoDTO(body)
        await validarPrecos(servicoDTO, tenantId)
        try {
            return await ServicoModel.create({ ...servicoDTO, tenantId })
        } catch (error) {
            if (error.code === 11000) {
                throw new AppError('Já existe um serviço com este nome', 409)
            }
            throw error
        }
    },

    async updateServico(id, tenantId, body) {
        const servicoDTO = updateServicoDTO(body)

        if (CAMPOS_DE_PRECO.some((campo) => campo in servicoDTO)) {
            const atual = await ServicoModel.findOne({ _id: id, tenantId })
            if (!atual) {
                throw new AppError('Serviço não encontrado', 404)
            }
            const final = Object.fromEntries(CAMPOS_DE_PRECO.map((campo) => [campo, campo in servicoDTO ? servicoDTO[campo] : atual[campo]]))
            await validarPrecos(final, tenantId)
        }

        const servico = await ServicoModel.findOneAndUpdate(
            { _id: id, tenantId },
            { $set: servicoDTO },
            { new: true, runValidators: true }
        )

        if (!servico) {
            throw new AppError('Serviço não encontrado', 404)
        }

        return servico
    },

    async deleteServico(id, tenantId) {
        const servico = await ServicoModel.findOne({ _id: id, tenantId }, 'modulo')
        if (!servico) {
            throw new AppError('Serviço não encontrado', 404)
        }
        if (servico.modulo) {
            throw new AppError('Este é um serviço padrão do sistema e não pode ser excluído. Ajuste só o preço e o repasse.', 400)
        }
        await ServicoModel.deleteOne({ _id: id, tenantId })
        return null
    },
}