import { LinkController } from './link.controller.js'
import { authenticate, authorize } from '../shared/middlewares/auth.middleware.js'
import { exigirAssinaturaAtiva } from '../shared/middlewares/assinatura.middleware.js'
import AppError from '../../errors/AppError.js'

// Limite simples por IP para criar reservas (cada uma chama o Mercado Pago): 12 a cada 15 minutos.
const tentativas = new Map()
// Atrás do Caddy, o IP do paciente vem no X-Forwarded-For.
function limitarReservas(req) {
    const ip = String(req.headers['x-forwarded-for'] ?? req.ip).split(',')[0].trim()
    const agora = Date.now()
    const janela = 15 * 60 * 1000
    const lista = (tentativas.get(ip) ?? []).filter((t) => agora - t < janela)
    if (lista.length >= 12) throw new AppError('Muitas tentativas. Espere alguns minutos e tente de novo.', 429)
    lista.push(agora)
    tentativas.set(ip, lista)
    if (tentativas.size > 5000) tentativas.clear()
}

export async function linkAgendamentoRoutes(fastify) {
    // Público (sem login): a página do paciente.
    fastify.get('/publico/agendar/:slug', LinkController.catalogo)
    fastify.get('/publico/agendar/:slug/horarios', LinkController.horarios)
    fastify.post('/publico/agendar/:slug/reservas', { preHandler: limitarReservas }, LinkController.criarReserva)
    fastify.get('/publico/reservas/:codigo', LinkController.consultar)

    // Clínica: a dona e a recepção configuram o link; só a dona liga a conta do Mercado Pago (é dinheiro da clínica).
    fastify.register(async function (fastify) {
        fastify.addHook('preHandler', authenticate)
        fastify.addHook('preHandler', exigirAssinaturaAtiva)
        const equipe = { preHandler: authorize(['admin', 'recepcao', 'super_admin']) }
        const soDona = { preHandler: authorize(['admin', 'super_admin']) }

        fastify.get('/configuracao/link', equipe, LinkController.obter)
        fastify.patch('/configuracao/link', equipe, LinkController.salvar)
        fastify.put('/configuracao/link/mercadopago', soDona, LinkController.conectarMercadoPago)
        fastify.delete('/configuracao/link/mercadopago', soDona, LinkController.desconectarMercadoPago)
    })
}
