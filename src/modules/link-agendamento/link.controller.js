import { LinkConfigService, LinkPublicoService } from './link.service.js'

export const LinkController = {
    // ----- Clínica (Configurações) -----
    async obter(req, reply) {
        return reply.send({ data: await LinkConfigService.obter(req.user.tenantId) })
    },

    async salvar(req, reply) {
        const data = await LinkConfigService.salvar(req.user.tenantId, req.body)
        return reply.send({ data, message: data.ativo ? 'Link de agendamento ligado' : 'Link de agendamento salvo' })
    },

    async conectarMercadoPago(req, reply) {
        const data = await LinkConfigService.conectarMercadoPago(req.user.tenantId, req.body)
        return reply.send({ data, message: 'Conta do Mercado Pago conectada' })
    },

    async desconectarMercadoPago(req, reply) {
        const data = await LinkConfigService.desconectarMercadoPago(req.user.tenantId)
        return reply.send({ data, message: 'Conta do Mercado Pago desconectada e link desligado' })
    },

    // ----- Página pública do paciente -----
    async catalogo(req, reply) {
        return reply.send({ data: await LinkPublicoService.catalogo(req.params.slug) })
    },

    async horarios(req, reply) {
        return reply.send({ data: await LinkPublicoService.horarios(req.params.slug, req.query) })
    },

    async criarReserva(req, reply) {
        const data = await LinkPublicoService.criarReserva(req.params.slug, req.body)
        return reply.code(201).send({ data })
    },

    async consultar(req, reply) {
        return reply.send({ data: await LinkPublicoService.consultar(req.params.codigo) })
    },
}
