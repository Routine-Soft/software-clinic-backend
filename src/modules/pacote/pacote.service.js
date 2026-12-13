import mongoose from 'mongoose'
import PacoteModel from './pacote.model.js'
import AgendaModel from '../agenda/agenda.model.js'
import ServicoModel from '../servico/servico.model.js'
import PacienteModel from '../paciente/paciente.model.js'
import AppError from '../../errors/AppError.js'

export const FORMAS_PACOTE = ['pix', 'dinheiro', 'cartao_credito', 'cartao_debito']

const arredondar = (valor) => Math.round((Number(valor) || 0) * 100) / 100

// Valor de cada sessão do pacote: é o que entra no faturamento quando ela é realizada e a base do repasse.
export function valorDaSessao(pacote) {
    return arredondar(pacote.valor / pacote.atendimentos)
}

// Preço do serviço na forma escolhida: no cartão vale o `precoCartao`, se a clínica cadastrou um.
export function precoNaForma(servico, forma) {
    const cartao = forma === 'cartao_credito' || forma === 'cartao_debito'
    return cartao && servico.precoCartao !== null && servico.precoCartao !== undefined ? servico.precoCartao : servico.preco
}

// Sessão que gasta o pacote: agendada, realizada ou falta (a não ser que a clínica tenha devolvido a sessão).
// Cancelada não conta: volta para o pacote.
const GASTA = {
    $or: [
        { status: { $in: ['aguardando', 'realizado'] } },
        { status: 'faltou', pacoteSessaoDevolvida: { $ne: true } },
    ],
}

// Quantas sessões de cada pacote estão realizadas, agendadas, em falta (contando ou devolvidas).
async function usoDosPacotes(tenantId, pacoteIds) {
    if (!pacoteIds.length) return new Map()
    const linhas = await AgendaModel.aggregate([
        { $match: { tenantId: new mongoose.Types.ObjectId(String(tenantId)), pacoteId: { $in: pacoteIds.map((id) => new mongoose.Types.ObjectId(String(id))) } } },
        {
            $group: {
                _id: '$pacoteId',
                realizadas: { $sum: { $cond: [{ $eq: ['$status', 'realizado'] }, 1, 0] } },
                agendadas: { $sum: { $cond: [{ $eq: ['$status', 'aguardando'] }, 1, 0] } },
                faltas: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'faltou'] }, { $ne: ['$pacoteSessaoDevolvida', true] }] }, 1, 0] } },
                faltasDevolvidas: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'faltou'] }, { $eq: ['$pacoteSessaoDevolvida', true] }] }, 1, 0] } },
            },
        },
    ])
    return new Map(linhas.map((l) => [String(l._id), l]))
}

function comUso(pacote, uso) {
    const u = uso ?? { realizadas: 0, agendadas: 0, faltas: 0, faltasDevolvidas: 0 }
    const usadas = u.realizadas + u.agendadas + u.faltas
    return {
        ...pacote,
        valorSessao: valorDaSessao(pacote),
        uso: {
            realizadas: u.realizadas,
            agendadas: u.agendadas,
            faltas: u.faltas,
            faltasDevolvidas: u.faltasDevolvidas,
            restantes: Math.max(pacote.atendimentos - usadas, 0),
        },
    }
}

async function pacoteDaClinica(id, tenantId) {
    if (!mongoose.isValidObjectId(id)) throw new AppError('Pacote não encontrado', 404)
    const pacote = await PacoteModel.findOne({ _id: id, tenantId })
    if (!pacote) throw new AppError('Pacote não encontrado', 404)
    return pacote
}

async function restantesDe(pacote) {
    const usadas = await AgendaModel.countDocuments({ tenantId: pacote.tenantId, pacoteId: pacote._id, ...GASTA })
    return pacote.atendimentos - usadas
}

export const PacoteService = {
    // Pacotes do paciente (mais novos primeiro), com quanto de cada um já foi usado.
    async doPaciente(pacienteId, tenantId) {
        if (!mongoose.isValidObjectId(pacienteId)) throw new AppError('Paciente não encontrado', 404)
        const pacotes = await PacoteModel.find({ tenantId, pacienteId })
            .populate('recebidoPor', 'nomeCompleto')
            .sort({ createdAt: -1 })
            .lean()
        const uso = await usoDosPacotes(tenantId, pacotes.map((p) => p._id))
        return pacotes.map((p) => comUso(p, uso.get(String(p._id))))
    },

    // Venda do pacote: o paciente paga tudo no ato, na forma escolhida (no cartão, com o preço do cartão, se houver).
    async vender(body, usuario) {
        const { tenantId } = usuario
        const { pacienteId, servicoId, formaPagamento } = body ?? {}
        if (!FORMAS_PACOTE.includes(formaPagamento)) throw new AppError('Escolha a forma de pagamento do pacote', 400)
        if (!mongoose.isValidObjectId(pacienteId) || !(await PacienteModel.exists({ _id: pacienteId, tenantId }))) {
            throw new AppError('Paciente não encontrado', 404)
        }
        const servico = mongoose.isValidObjectId(servicoId) ? await ServicoModel.findOne({ _id: servicoId, tenantId }).lean() : null
        if (!servico) throw new AppError('Serviço não encontrado', 404)
        if (!(servico.atendimentos > 1)) throw new AppError('Este serviço é de um atendimento só: agende como consulta avulsa', 400)

        const pacote = await PacoteModel.create({
            pacienteId,
            servicoId,
            nome: servico.nome,
            atendimentos: servico.atendimentos,
            valor: arredondar(precoNaForma(servico, formaPagamento)),
            formaPagamento,
            pagoEm: new Date(),
            recebidoPor: usuario.id,
            tenantId,
        })
        return comUso(pacote.toObject(), null)
    },

    // Encerra o pacote (não dá mais para agendar sessões dele) e registra quanto foi devolvido ao paciente.
    // A clínica decide: devolver as sessões não usadas, uma parte ou nada.
    async encerrar(id, usuario, body) {
        const pacote = await pacoteDaClinica(id, usuario.tenantId)
        if (pacote.encerradoEm) throw new AppError('Este pacote já foi encerrado', 409)
        if (await AgendaModel.exists({ tenantId: usuario.tenantId, pacoteId: pacote._id, status: 'aguardando' })) {
            throw new AppError('Este pacote ainda tem sessões agendadas: cancele ou conclua essas sessões antes de encerrar', 409)
        }
        const devolvido = arredondar(body?.devolvido ?? 0)
        if (!Number.isFinite(devolvido) || devolvido < 0 || devolvido > pacote.valor) {
            throw new AppError('Informe um valor de devolução entre zero e o valor pago no pacote', 400)
        }
        pacote.encerradoEm = new Date()
        pacote.encerradoPor = usuario.id
        pacote.devolvido = devolvido
        pacote.observacao = String(body?.observacao ?? '').slice(0, 500)
        await pacote.save()
        const uso = await usoDosPacotes(usuario.tenantId, [pacote._id])
        return comUso(pacote.toObject(), uso.get(String(pacote._id)))
    },

    // Venda registrada por engano: só sai enquanto nenhuma sessão foi agendada com ele.
    async remover(id, tenantId) {
        const pacote = await pacoteDaClinica(id, tenantId)
        if (await AgendaModel.exists({ tenantId, pacoteId: pacote._id })) {
            throw new AppError('Este pacote já tem sessões: encerre o pacote em vez de excluir', 409)
        }
        await pacote.deleteOne()
        return null
    },

    // Usado pelo agendamento: confere o pacote e devolve os dados de cada sessão (`quantidade` sessões novas).
    async sessoesDoPacote(pacoteId, pacienteId, tenantId, quantidade) {
        const pacote = await pacoteDaClinica(pacoteId, tenantId)
        if (pacote.encerradoEm) throw new AppError('Este pacote foi encerrado: não dá para agendar sessões dele', 409)
        if (String(pacote.pacienteId) !== String(pacienteId)) throw new AppError('Este pacote é de outro paciente', 400)
        const restantes = await restantesDe(pacote)
        if (restantes < quantidade) {
            throw new AppError(restantes > 0
                ? `Este pacote só tem ${restantes} ${restantes === 1 ? 'sessão' : 'sessões'} para agendar`
                : 'Todas as sessões deste pacote já foram usadas ou agendadas', 409)
        }
        return {
            servicoId: pacote.servicoId,
            convenioId: null,
            financeiro: { valor: valorDaSessao(pacote), parcelamento: 1, formasPagamento: [], pagoEm: pacote.pagoEm, recebidoPor: pacote.recebidoPor },
        }
    },

    // Devolver a sessão ao pacote só vale para quem está de volta ao pacote: confere se ainda cabe.
    async cabeMaisUma(pacoteId, tenantId) {
        const pacote = await pacoteDaClinica(pacoteId, tenantId)
        if (pacote.encerradoEm) throw new AppError('Este pacote foi encerrado', 409)
        if (await restantesDe(pacote) < 1) throw new AppError('Todas as sessões deste pacote já foram usadas ou agendadas', 409)
    },
}
