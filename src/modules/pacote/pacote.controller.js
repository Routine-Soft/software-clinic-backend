import { PacoteService } from './pacote.service.js'

export const PacoteController = {
    async doPaciente(req, reply) {
        const pacotes = await PacoteService.doPaciente(req.query.pacienteId, req.user.tenantId)
        return reply.send({ data: pacotes })
    },

    async vender(req, reply) {
        const pacote = await PacoteService.vender(req.body, req.user)
        return reply.code(201).send({ data: pacote, message: 'Pacote registrado e pago' })
    },

    async encerrar(req, reply) {
        const pacote = await PacoteService.encerrar(req.params.id, req.user, req.body)
        return reply.send({ data: pacote, message: 'Pacote encerrado' })
    },

    async remover(req, reply) {
        await PacoteService.remover(req.params.id, req.user.tenantId)
        return reply.send({ data: null, message: 'Pacote excluído' })
    },
}
