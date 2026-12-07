import { ConfiguracaoController } from './configuracao.controller.js'
import { authenticate, authorize } from '../shared/middlewares/auth.middleware.js'
import { exigirAssinaturaAtiva } from '../shared/middlewares/assinatura.middleware.js'

// Horário de atendimento: toda a equipe lê (a agenda mostra os dias fechados); a dona e a recepção mudam.
export async function configuracaoRoutes(fastify) {
    fastify.register(async function (fastify) {
        fastify.addHook('preHandler', authenticate)
        fastify.addHook('preHandler', exigirAssinaturaAtiva)

        fastify.get('/configuracao/horarios', ConfiguracaoController.horarios)
        fastify.patch('/configuracao/horarios', { preHandler: authorize(['admin', 'recepcao', 'super_admin']) }, ConfiguracaoController.salvarHorarios)
    })
}
