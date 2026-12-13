import { AgendaService } from './agenda.service.js'

export const AgendaController = {
    async getAllAgendas(req, reply) {
        const { tenantId } = req.user
        const { profissionalId, dataInicio, dataFim } = req.query
        const agendas = await AgendaService.findAll(tenantId, { profissionalId, dataInicio, dataFim })
        return reply.send({ data: agendas })
    },

    async getAgendaById(req, reply) {
        const { id } = req.params
        const { tenantId } = req.user
        const agenda = await AgendaService.findById(id, tenantId)
        return reply.send({ data: agenda })
    },

    async createAgenda(req, reply) {
        const { tenantId } = req.user
        const agenda = await AgendaService.createAgenda(req.body, tenantId)
        return reply.code(201).send({ data: agenda, message: 'Agendamento criado com sucesso' })
    },

    async updateAgenda(req, reply) {
        const { id } = req.params
        const { tenantId } = req.user
        const agenda = await AgendaService.updateAgenda(id, tenantId, req.body)
        return reply.send({ data: agenda, message: 'Agendamento atualizado com sucesso' })
    },

    async definirRealizado(req, reply) {
        const realizado = req.body?.realizado !== false
        const agenda = await AgendaService.definirRealizado(req.params.id, req.user, realizado)
        return reply.send({
            data: agenda,
            message: realizado ? 'Atendimento marcado como realizado' : 'Atendimento desmarcado como realizado',
        })
    },

    async definirFalta(req, reply) {
        const faltou = req.body?.faltou !== false
        const agenda = await AgendaService.definirFalta(req.params.id, req.user, faltou)
        return reply.send({
            data: agenda,
            message: faltou ? 'Falta registrada' : 'Falta desfeita',
        })
    },

    async decidirFaltaDoPacote(req, reply) {
        const devolver = req.body?.devolver === true
        const agenda = await AgendaService.decidirFaltaDoPacote(req.params.id, req.user, devolver)
        return reply.send({
            data: agenda,
            message: devolver ? 'Sessão devolvida ao pacote' : 'Sessão contada como usada',
        })
    },

    async marcarPagamento(req, reply) {
        const pago = req.body?.pago !== false
        const comProfissional = pago && req.body?.comProfissional === true
        const agenda = await AgendaService.marcarPagamento(req.params.id, req.user, { pago, parcela: req.body?.parcela, comProfissional })
        const message = !pago ? 'Pagamento desfeito' : comProfissional ? 'Registrado: o profissional recebeu. O valor será descontado do repasse dele.' : 'Pagamento registrado'
        return reply.send({ data: agenda, message })
    },

    async confirmacoes(req, reply) {
        const dados = await AgendaService.confirmacoes(req.user)
        return reply.send({ data: dados })
    },

    async cancelarAgenda(req, reply) {
        const { id } = req.params
        const { tenantId } = req.user
        const agenda = await AgendaService.cancelarAgenda(id, tenantId)
        return reply.send({ data: agenda, message: 'Agendamento cancelado com sucesso' })
    },

    async cancelarGrupoRecorrencia(req, reply) {
        const { grupoRecorrenciaId } = req.params
        const { tenantId } = req.user
        await AgendaService.cancelarGrupoRecorrencia(grupoRecorrenciaId, tenantId)
        return reply.send({ data: null, message: 'Agendamentos recorrentes cancelados com sucesso' })
    },

    async deleteAgenda(req, reply) {
        const { id } = req.params
        const { tenantId } = req.user
        await AgendaService.deleteAgenda(id, tenantId)
        return reply.send({ data: null, message: 'Agendamento removido com sucesso' })
    },
}