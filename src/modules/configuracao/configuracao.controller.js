import { ConfiguracaoService } from './configuracao.service.js'

export const ConfiguracaoController = {
    async horarios(req, reply) {
        return reply.send({ data: await ConfiguracaoService.horarios(req.user.tenantId) })
    },

    async salvarHorarios(req, reply) {
        const data = await ConfiguracaoService.salvarHorarios(req.user.tenantId, req.body)
        return reply.send({ data, message: 'Horários salvos' })
    },
}
