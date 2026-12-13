import mongoose from 'mongoose'
import AgendaModel from './agenda.model.js'
import ProfissionalModel from '../profissional/profissional.model.js'
import CobrancaModel from '../cobranca/cobranca.model.js'
import ConvenioModel, { pagaOPlano } from '../convenio/convenio.model.js'
import UserModel from '../user/user.model.js'
import { createAgendaDTO, updateAgendaDTO } from './agenda.dto.js'
import { hojeDiaPuro } from '../shared/utils/dia-puro.js'
import { regraDoServico, calcularComissao } from '../servico/servico.regras.js'
import { AcompanhamentoService } from '../paciente/acompanhamento.service.js'
import AppError from '../../errors/AppError.js'
import { alertarPrimeiroAgendamento } from './primeiro-agendamento.alerta.js'
import { PacoteService } from '../pacote/pacote.service.js'

const COMISSAO_PAGA = 'O repasse deste atendimento já foi pago ao profissional'

// Quem pode confirmar um atendimento na clínica em que a recepção confirma. É um controle sobre o repasse, por isso
// o profissional não confirma o próprio atendimento (o médico dono da clínica entra como admin).
const QUEM_CONFIRMA = ['admin', 'recepcao', 'super_admin']

// O que a agenda mostra do pacote de uma sessão.
const CAMPOS_PACOTE = 'nome atendimentos valor formaPagamento pagoEm encerradoEm'

const LEMBRETE_VAZIO = { enviadoEm: null, mensagemId: null, situacao: null, erro: null }

async function buscarCompleta(id, tenantId) {
    return await AgendaModel.findOne({ _id: id, tenantId })
        .populate('pacienteId')
        .populate('profissionalId')
        .populate('salaId')
        .populate('servicoId')
        .populate('convenioId')
        .populate('cobrancaId')
        .populate('pacoteId', CAMPOS_PACOTE)
}

// As datas dos agendamentos são "dia puro" gravado como meia-noite UTC. Por isso o dia da semana e o
// avanço de dia usam métodos UTC: com getDay()/setDate() locais, num fuso negativo (Brasil) a meia-noite
// UTC cai na noite do dia anterior e a série sai um dia deslocada (escolhe quarta, cria quinta).
function gerarDatasRecorrencia(dataInicio, dataFim, diasSemana) {
    const datas = []
    const atual = new Date(dataInicio)
    const fim = new Date(dataFim)

    while (atual <= fim) {
        if (diasSemana.includes(atual.getUTCDay())) {
            datas.push(new Date(atual))
        }
        atual.setUTCDate(atual.getUTCDate() + 1)
    }

    return datas
}

// O plano paga o atendimento: o paciente só deve a coparticipação, se houver.
async function regraDoConvenio(convenioId, tenantId) {
    const convenio = convenioId ? await ConvenioModel.findOne({ _id: convenioId, tenantId }).lean() : null
    const plano = pagaOPlano(convenio)
    return { plano, coparticipacao: plano ? (convenio.coparticipacao ?? 0) : 0 }
}

// Atendimento realizado: gera a comissão (repasse) pendente do profissional, com a regra que o serviço tem agora.
// `agenda` precisa vir com o servicoId populado.
function marcarComoRealizado(agenda) {
    agenda.status = 'realizado'
    agenda.realizadoEm = new Date()
    const regra = regraDoServico(agenda.servicoId, agenda.convenioId)
    agenda.comissao = {
        valor: calcularComissao(regra, agenda.financeiro?.valor),
        percentual: regra.comissaoTipo === 'percentual' ? regra.comissao : null,
        pagamentoId: null,
    }
}

function voltarParaAguardando(agenda) {
    agenda.status = 'aguardando'
    agenda.realizadoEm = null
    agenda.comissao = { valor: 0, percentual: null, pagamentoId: null }
}

// Agendamento que o usuário pode marcar como realizado ou falta, com o servicoId populado.
async function agendaParaConfirmar(id, usuario) {
    const { tenantId } = usuario
    const agenda = await AgendaModel.findOne({ _id: id, tenantId }).populate('servicoId')
    if (!agenda) {
        throw new AppError('Agendamento não encontrado', 404)
    }

    const clinica = await UserModel.findById(tenantId, 'confirmacaoAtendimento').lean()
    if (clinica?.confirmacaoAtendimento === 'recepcao') {
        if (!QUEM_CONFIRMA.includes(usuario.role)) {
            throw new AppError('Nesta clínica, o atendimento é confirmado pela recepção ou pela administração', 403)
        }
    } else if (usuario.role === 'profissional') {
        const doProprio = await ProfissionalModel.exists({ _id: agenda.profissionalId, tenantId, usuarioId: usuario.id })
        if (!doProprio) {
            throw new AppError('Você só pode marcar os seus próprios atendimentos', 403)
        }
    }
    return agenda
}

export const AgendaService = {
    async findAll(tenantId, filtros = {}) {
        const query = { tenantId }

        if (filtros.profissionalId) {
            query.profissionalId = filtros.profissionalId
        }

        if (filtros.dataInicio && filtros.dataFim) {
            query.data = { $gte: new Date(filtros.dataInicio), $lte: new Date(filtros.dataFim) }
        }

        return await AgendaModel.find(query)
            .populate('pacienteId')
            .populate('profissionalId')
            .populate('salaId')
            .populate('servicoId')
            .populate('convenioId')
            .populate('cobrancaId')
            .populate('pacoteId', CAMPOS_PACOTE)
            .sort({ data: 1, horaInicio: 1 })
    },

    async findById(id, tenantId) {
        const agenda = await buscarCompleta(id, tenantId)

        if (!agenda) {
            throw new AppError('Agendamento não encontrado', 404)
        }
        return agenda
    },

    async createAgenda(body, tenantId) {
        const agendaDTO = createAgendaDTO(body)

        // Sessão(ões) de um pacote já pago: o pacote decide o serviço e o valor de cada sessão.
        // `repetir.quantidade`: agenda várias sessões de uma vez, uma por semana, no mesmo dia e horário.
        if (agendaDTO.pacoteId) {
            const quantidade = Math.max(1, Math.min(Number(body.repetir?.quantidade) || 1, 100))
            const sessao = await PacoteService.sessoesDoPacote(agendaDTO.pacoteId, agendaDTO.pacienteId, tenantId, quantidade)
            const base = { ...agendaDTO, ...sessao, financeiro: { ...sessao.financeiro, vencimento: agendaDTO.data } }
            if (quantidade === 1) {
                const agenda = await AgendaModel.create({ ...base, tenantId })
                await AcompanhamentoService.registrarConsulta(tenantId, agenda.pacienteId, agenda.profissionalId, agenda.data)
                return agenda
            }
            const inicio = new Date(agendaDTO.data)
            const grupoRecorrenciaId = new mongoose.Types.ObjectId()
            const documentos = Array.from({ length: quantidade }, (_, i) => {
                const data = new Date(inicio.getTime() + i * 7 * 24 * 60 * 60 * 1000)
                return { ...base, data, financeiro: { ...base.financeiro, vencimento: data }, tenantId, grupoRecorrenciaId }
            })
            const agendas = await AgendaModel.insertMany(documentos)
            await AcompanhamentoService.registrarConsulta(tenantId, agendaDTO.pacienteId, agendaDTO.profissionalId, inicio)
            await alertarPrimeiroAgendamento(tenantId, agendas.length)
            return agendas
        }

        const { plano, coparticipacao } = await regraDoConvenio(agendaDTO.convenioId, tenantId)
        agendaDTO.financeiro.coparticipacao = coparticipacao
        if (plano) {
            agendaDTO.financeiro.formasPagamento = []
            agendaDTO.financeiro.parcelamento = 1
        }

        if (!body.repetir) {
            const agenda = await AgendaModel.create({ ...agendaDTO, tenantId })
            await AcompanhamentoService.registrarConsulta(tenantId, agenda.pacienteId, agenda.profissionalId, agenda.data)
            return agenda
        }

        const { diasSemana, dataFim } = body.repetir
        const datas = gerarDatasRecorrencia(agendaDTO.data, dataFim, diasSemana)

        if (datas.length === 0) {
            throw new AppError('Nenhuma data válida encontrada para a recorrência informada', 400)
        }

        // Cada agendamento da série é uma consulta avulsa, com o seu próprio pagamento.
        const grupoRecorrenciaId = new mongoose.Types.ObjectId()
        const documentos = datas.map((data) => ({ ...agendaDTO, data, tenantId, grupoRecorrenciaId }))

        const agendas = await AgendaModel.insertMany(documentos)
        await AcompanhamentoService.registrarConsulta(tenantId, agendaDTO.pacienteId, agendaDTO.profissionalId, datas[0])
        await alertarPrimeiroAgendamento(tenantId, agendas.length)
        return agendas
    },

    async updateAgenda(id, tenantId, body) {
        const agendaDTO = updateAgendaDTO(body)

        // A comissão de um atendimento realizado foi calculada com o profissional, o serviço, o convênio e o valor
        // dele; trocar qualquer um deixaria a comissão errada.
        const atual = await AgendaModel.findOne({ _id: id, tenantId })
        if (!atual) {
            throw new AppError('Agendamento não encontrado', 404)
        }
        const trocaRegra = ['profissionalId', 'servicoId', 'convenioId'].some((campo) => campo in agendaDTO && String(agendaDTO[campo] ?? null) !== String(atual[campo] ?? null))
        const trocaValor = 'financeiro' in agendaDTO && Number(agendaDTO.financeiro?.valor) !== Number(atual.financeiro?.valor)
        if (atual.status === 'realizado' && (trocaRegra || trocaValor)) {
            throw new AppError('Desmarque o atendimento como realizado antes de trocar o profissional, o serviço, o convênio ou o valor', 409)
        }
        // Sessão de pacote: serviço, paciente e valor vêm do pacote. Trocar o dia de uma falta = reagendar a sessão.
        if (atual.pacoteId) {
            const trocaPaciente = 'pacienteId' in agendaDTO && String(agendaDTO.pacienteId) !== String(atual.pacienteId)
            const trocaServico = 'servicoId' in agendaDTO && String(agendaDTO.servicoId) !== String(atual.servicoId)
            if (trocaPaciente || trocaServico || trocaValor) {
                throw new AppError('Esta é uma sessão de pacote: o paciente, o serviço e o valor não mudam', 409)
            }
            delete agendaDTO.financeiro
            delete agendaDTO.convenioId
        }

        // Lembrete já enviado vale para o horário antigo: com outro dia, horário ou paciente, um novo será enviado.
        const trocaDia = 'data' in agendaDTO && new Date(agendaDTO.data).getTime() !== atual.data?.getTime()
        const trocaHorario = trocaDia || ['horaInicio', 'pacienteId'].some((campo) => campo in agendaDTO && String(agendaDTO[campo] ?? null) !== String(atual[campo] ?? null))
        const alteracoes = trocaHorario ? { ...agendaDTO, lembrete: LEMBRETE_VAZIO } : { ...agendaDTO }
        if (atual.pacoteId && atual.status === 'faltou' && trocaDia) {
            if (atual.pacoteSessaoDevolvida) await PacoteService.cabeMaisUma(atual.pacoteId, tenantId)
            Object.assign(alteracoes, { status: 'aguardando', pacoteSessaoDevolvida: false })
        }
        // Editar o agendamento não mexe no pagamento: isso só muda por marcarPagamento.
        if (alteracoes.financeiro) {
            const trocaConvenio = 'convenioId' in agendaDTO && String(agendaDTO.convenioId ?? null) !== String(atual.convenioId ?? null)
            const coparticipacao = trocaConvenio
                ? (await regraDoConvenio(agendaDTO.convenioId, tenantId)).coparticipacao
                : (atual.financeiro?.coparticipacao ?? 0)
            alteracoes.financeiro = { ...alteracoes.financeiro, pagoEm: atual.financeiro?.pagoEm ?? null, coparticipacao }
        }

        const agenda = await AgendaModel.findOneAndUpdate(
            { _id: id, tenantId },
            { $set: alteracoes },
            { new: true, runValidators: true }
        )

        if (!agenda) {
            throw new AppError('Agendamento não encontrado', 404)
        }
        // Trocou o paciente ou o profissional: o novo par também passa a constar como acompanhamento.
        if (agenda.status !== 'cancelado') {
            await AcompanhamentoService.registrarConsulta(tenantId, agenda.pacienteId, agenda.profissionalId, agenda.data)
        }

        return agenda
    },

    // Marca (ou desmarca) o atendimento como realizado. Marcar gera a comissão pendente do profissional, com o valor
    // que o serviço tem agora; desmarcar só é possível enquanto essa comissão não foi paga.
    async definirRealizado(id, usuario, realizado) {
        const agenda = await agendaParaConfirmar(id, usuario)

        if (realizado) {
            if (agenda.status === 'cancelado') {
                throw new AppError('Um agendamento cancelado não pode ser marcado como realizado', 400)
            }
            if (agenda.data > hojeDiaPuro()) {
                throw new AppError('Só é possível marcar como realizado a partir do dia do atendimento', 400)
            }
            if (agenda.status !== 'realizado') marcarComoRealizado(agenda)
        } else if (agenda.status === 'realizado') {
            if (agenda.comissao?.pagamentoId) {
                throw new AppError(`${COMISSAO_PAGA}; não dá para desmarcar`, 409)
            }
            voltarParaAguardando(agenda)
        }

        await agenda.save()
        return await buscarCompleta(agenda._id, usuario.tenantId)
    },

    // Paciente não veio: diferente de cancelado, e sem repasse para o profissional.
    async definirFalta(id, usuario, faltou) {
        const agenda = await agendaParaConfirmar(id, usuario)

        if (faltou) {
            if (agenda.status === 'cancelado') {
                throw new AppError('Um agendamento cancelado não pode ser marcado como falta', 400)
            }
            if (agenda.data > hojeDiaPuro()) {
                throw new AppError('Só é possível marcar a falta a partir do dia do atendimento', 400)
            }
            if (agenda.comissao?.pagamentoId) {
                throw new AppError(`${COMISSAO_PAGA}; não dá para marcar a falta`, 409)
            }
            agenda.status = 'faltou'
            agenda.realizadoEm = null
            agenda.comissao = { valor: 0, percentual: null, pagamentoId: null }
        } else if (agenda.status === 'faltou') {
            // A sessão tinha voltado para o pacote: só volta a ser desta consulta se o pacote ainda tiver lugar.
            if (agenda.pacoteId && agenda.pacoteSessaoDevolvida) await PacoteService.cabeMaisUma(agenda.pacoteId, usuario.tenantId)
            voltarParaAguardando(agenda)
            agenda.pacoteSessaoDevolvida = false
        }

        await agenda.save()
        return await buscarCompleta(agenda._id, usuario.tenantId)
    },

    // Falta numa sessão de pacote: a clínica decide se a sessão volta para o pacote (devolver) ou conta como usada.
    async decidirFaltaDoPacote(id, usuario, devolver) {
        if (!QUEM_CONFIRMA.includes(usuario.role)) {
            throw new AppError('Só a recepção ou a administração decide a falta da sessão do pacote', 403)
        }
        const agenda = await AgendaModel.findOne({ _id: id, tenantId: usuario.tenantId })
        if (!agenda) throw new AppError('Agendamento não encontrado', 404)
        if (!agenda.pacoteId) throw new AppError('Este agendamento não é de um pacote', 400)
        if (agenda.status !== 'faltou') throw new AppError('Só a sessão marcada como falta pode voltar para o pacote', 400)
        if (!devolver && agenda.pacoteSessaoDevolvida) await PacoteService.cabeMaisUma(agenda.pacoteId, usuario.tenantId)
        agenda.pacoteSessaoDevolvida = !!devolver
        await agenda.save()
        return await buscarCompleta(agenda._id, usuario.tenantId)
    },

    // Registra (ou desfaz) o pagamento do paciente: do agendamento ou, em pacote com cobrança, de uma parcela dela.
    // `comProfissional`: o paciente pagou ao profissional; o valor sai do repasse dele.
    async marcarPagamento(id, usuario, { pago, parcela, comProfissional = false }) {
        const { tenantId } = usuario
        if (!QUEM_CONFIRMA.includes(usuario.role)) {
            throw new AppError('Só a recepção ou a administração marca o pagamento', 403)
        }
        const agenda = await AgendaModel.findOne({ _id: id, tenantId })
        if (!agenda) {
            throw new AppError('Agendamento não encontrado', 404)
        }

        if (agenda.pacoteId) {
            throw new AppError('Esta sessão já foi paga no pacote', 400)
        }
        const pagoEm = pago ? new Date() : null
        const recebidoPor = pago ? usuario.id : null
        if (agenda.cobrancaId) {
            const cobranca = await CobrancaModel.findOne({ _id: agenda.cobrancaId, tenantId })
            const linha = cobranca?.parcelas.find((p) => p.numero === (parcela ?? 1))
            if (!linha) {
                throw new AppError('Parcela não encontrada', 404)
            }
            linha.pagoEm = pagoEm
            linha.recebidoPor = recebidoPor
            await cobranca.save()
        } else {
            const { plano } = await regraDoConvenio(agenda.convenioId, tenantId)
            if (plano && !(agenda.financeiro?.coparticipacao > 0)) {
                throw new AppError('Este atendimento é pago pelo plano', 400)
            }
            if (!plano && Number(agenda.financeiro?.valor) === 0) {
                throw new AppError('Este atendimento é gratuito', 400)
            }
            // Com o repasse já pago, mudar quem ficou com o dinheiro deixaria o acerto com o profissional errado.
            const novoComProfissional = pago && !!comProfissional
            if (agenda.comissao?.pagamentoId && novoComProfissional !== !!agenda.financeiro?.comProfissional) {
                throw new AppError(COMISSAO_PAGA, 409)
            }
            await AgendaModel.updateOne({ _id: id, tenantId }, { $set: { 'financeiro.pagoEm': pagoEm, 'financeiro.recebidoPor': recebidoPor, 'financeiro.comProfissional': novoComProfissional } })
        }
        return await buscarCompleta(id, tenantId)
    },

    // Chamado ao finalizar o atendimento no prontuário. Na clínica sem confirmação, a consulta passa a contar como
    // realizada e gera o repasse; na clínica em que a recepção confirma, fica só o aviso de que o profissional finalizou.
    async realizarPeloAtendimento(agendaId, tenantId) {
        const agenda = await AgendaModel.findOne({ _id: agendaId, tenantId }).populate('servicoId')
        if (!agenda) return null
        agenda.finalizadoEm = new Date()
        const clinica = await UserModel.findById(tenantId, 'confirmacaoAtendimento').lean()
        if (agenda.status === 'aguardando' && clinica?.confirmacaoAtendimento !== 'recepcao') marcarComoRealizado(agenda)
        await agenda.save()
        return agenda
    },

    // A clínica deixou de confirmar: o que o profissional já finalizou segue a regra nova e conta como realizado.
    async realizarFinalizados(tenantId) {
        const agendas = await AgendaModel.find({ tenantId, status: 'aguardando', finalizadoEm: { $ne: null } }).populate('servicoId')
        for (const agenda of agendas) {
            marcarComoRealizado(agenda)
            await agenda.save()
        }
    },

    // Como a clínica confirma os atendimentos e, para quem resolve, o que ficou em aberto: em qualquer modo, consulta de
    // dia anterior sem desfecho; na clínica em que a recepção confirma, também a de hoje que já passou ou foi finalizada.
    // Vem do servidor a cada tela: a sessão salva no navegador envelhece.
    async confirmacoes(usuario) {
        const clinica = await UserModel.findById(usuario.tenantId, 'confirmacaoAtendimento').lean()
        const modo = clinica?.confirmacaoAtendimento ?? 'automatica'
        if (!QUEM_CONFIRMA.includes(usuario.role)) return { modo, pendentes: [] }

        const hoje = hojeDiaPuro()
        const agendas = await AgendaModel.find({ tenantId: usuario.tenantId, status: 'aguardando', data: { $lte: hoje } })
            .populate('pacienteId', 'nome')
            .populate('profissionalId', 'nome')
            .populate('servicoId', 'nome')
            .sort({ data: 1, horaInicio: 1 })
            .limit(300)

        const agora = new Date().toLocaleTimeString('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })
        const emAberto = (a) => a.data < hoje || (modo === 'recepcao' && (a.finalizadoEm || a.horaFim <= agora))
        return { modo, pendentes: agendas.filter(emAberto) }
    },

    async cancelarAgenda(id, tenantId) {
        const agenda = await AgendaModel.findOne({ _id: id, tenantId })
        if (!agenda) {
            throw new AppError('Agendamento não encontrado', 404)
        }
        if (agenda.comissao?.pagamentoId) {
            throw new AppError(`${COMISSAO_PAGA}; não dá para cancelar`, 409)
        }

        agenda.status = 'cancelado'
        agenda.realizadoEm = null
        agenda.comissao = { valor: 0, percentual: null, pagamentoId: null }
        await agenda.save()
        return agenda
    },

    // Cancela só as sessões que ainda não aconteceram: as já realizadas continuam valendo (e com a comissão delas).
    async cancelarGrupoRecorrencia(grupoRecorrenciaId, tenantId) {
        await AgendaModel.updateMany(
            { grupoRecorrenciaId, tenantId, status: 'aguardando' },
            { $set: { status: 'cancelado' } }
        )
        return null
    },

    async deleteAgenda(id, tenantId) {
        const agenda = await AgendaModel.findOne({ _id: id, tenantId })
        if (!agenda) {
            throw new AppError('Agendamento não encontrado', 404)
        }
        if (agenda.comissao?.pagamentoId) {
            throw new AppError(`${COMISSAO_PAGA}; não dá para remover`, 409)
        }
        await agenda.deleteOne()
        // Última sessão da série: a cobrança sai junto.
        if (agenda.cobrancaId && !(await AgendaModel.exists({ tenantId, cobrancaId: agenda.cobrancaId }))) {
            await CobrancaModel.deleteOne({ _id: agenda.cobrancaId, tenantId })
        }
        return null
    },
}