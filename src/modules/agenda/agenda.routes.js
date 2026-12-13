import { AgendaController } from './agenda.controller.js'
import { authenticate } from '../shared/middlewares/auth.middleware.js'
import { exigirAssinaturaAtiva } from '../shared/middlewares/assinatura.middleware.js'

export async function agendaRoutes(fastify) {

    fastify.register(async function (fastify) {

        fastify.addHook('preHandler', authenticate)
        fastify.addHook('preHandler', exigirAssinaturaAtiva)

        fastify.get('/agendas', AgendaController.getAllAgendas)
        fastify.get('/agendas/confirmacoes', AgendaController.confirmacoes)
        fastify.get('/agendas/:id', AgendaController.getAgendaById)
        fastify.post('/agendas', AgendaController.createAgenda)
        fastify.patch('/agendas/:id', AgendaController.updateAgenda)
        fastify.patch('/agendas/:id/realizado', AgendaController.definirRealizado)
        fastify.patch('/agendas/:id/falta', AgendaController.definirFalta)
        fastify.patch('/agendas/:id/falta-pacote', AgendaController.decidirFaltaDoPacote)
        fastify.patch('/agendas/:id/pagamento', AgendaController.marcarPagamento)
        fastify.post('/agendas/:id/cancelar', AgendaController.cancelarAgenda)
        fastify.post('/agendas/grupo/:grupoRecorrenciaId/cancelar', AgendaController.cancelarGrupoRecorrencia)
        fastify.delete('/agendas/:id', AgendaController.deleteAgenda)
    })
}