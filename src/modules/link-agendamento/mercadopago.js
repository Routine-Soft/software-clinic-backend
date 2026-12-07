import AppError from '../../errors/AppError.js'

// Chamadas à API do Mercado Pago com o Access Token DA CLÍNICA (o dinheiro cai na conta dela).
// API de Orders (Checkout Transparente: Pix e cartão sem sair da página). Veio do Lolita Bronze.
// Sem webhook: cada clínica teria de configurar o aviso no painel dela. A página do paciente pergunta a situação a
// cada poucos segundos e uma rotina no servidor confere as reservas pendentes (link.service.js).
const MP_API = 'https://api.mercadopago.com'

export async function chamarMercadoPago(accessToken, metodo, caminho, { corpo, idempotencyKey } = {}) {
    const resposta = await fetch(`${MP_API}${caminho}`, {
        method: metodo,
        headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            ...(idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : {}),
        },
        body: corpo ? JSON.stringify(corpo) : undefined,
        signal: AbortSignal.timeout(20000),
    })

    const dados = await resposta.json().catch(() => ({}))
    if (!resposta.ok) {
        const detalhes = Array.isArray(dados.errors)
            ? dados.errors.flatMap((e) => [e.code, e.message, ...(Array.isArray(e.details) ? e.details : [])]).filter(Boolean)
            : []
        const erro = new Error([dados.message, ...detalhes].filter(Boolean).join(' — ') || `HTTP ${resposta.status}`)
        erro.status = resposta.status
        // 402: a order foi criada, mas o pagamento falhou (ex.: cartão recusado). O corpo traz a order.
        erro.dados = dados
        throw erro
    }
    return dados
}

// O pagamento de dentro da order (a reserva sempre tem um só).
export function pagamentoDaOrder(order) {
    return order?.transactions?.payments?.[0] ?? {}
}

// Erro do Mercado Pago em frase que o paciente entende (o detalhe técnico vai para o log).
export function erroDoMercadoPago(error, acao) {
    const mensagem = error?.message ?? ''
    if (mensagem.includes('payer and collector must be real or test users') || mensagem.includes('email')) {
        return new AppError('O e-mail informado não pode ser usado neste pagamento. Confira o e-mail e tente de novo.', 400)
    }
    if (mensagem.toLowerCase().includes('identification')) {
        return new AppError('Confira o CPF informado e tente de novo.', 400)
    }
    return new AppError(`Não foi possível ${acao} agora. Tente de novo em instantes.`, 502)
}
