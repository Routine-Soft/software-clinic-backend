import { PacoteController } from './pacote.controller.js'
import { authenticate, authorize } from '../shared/middlewares/auth.middleware.js'
import { exigirAssinaturaAtiva } from '../shared/middlewares/assinatura.middleware.js'

export async function pacoteRoutes(fastify) {

    fastify.register(async function (fastify) {

        fastify.addHook('preHandler', authenticate)
        fastify.addHook('preHandler', exigirAssinaturaAtiva)

        // Quem agenda e recebe (recepção e administração) vende e encerra; o profissional só consulta.
        const daClinica = { preHandler: authorize(['admin', 'super_admin', 'recepcao', 'profissional']) }
        const recebe = { preHandler: authorize(['admin', 'super_admin', 'recepcao']) }

        fastify.get('/pacotes', daClinica, PacoteController.doPaciente)
        fastify.post('/pacotes', recebe, PacoteController.vender)
        fastify.post('/pacotes/:id/encerrar', recebe, PacoteController.encerrar)
        fastify.delete('/pacotes/:id', recebe, PacoteController.remover)
    })
}
