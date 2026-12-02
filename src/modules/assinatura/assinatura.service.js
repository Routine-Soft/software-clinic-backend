import mongoose from 'mongoose'
import { randomUUID } from 'node:crypto'
import { PreApproval } from 'mercadopago'
import { getMpClient } from '../../config/mercadopago.js'
import AssinaturaModel from './assinatura.model.js'
import PagamentoModel from './pagamento.model.js'
import { interpretarDocumento } from './documento.js'
import PlanoModel from '../plano/plano.model.js'
import UserModel from '../user/user.model.js'
import AppError from '../../errors/AppError.js'
import { IndicacaoService } from '../indicacao/indicacao.service.js'
import { exigirCabeNoPlano, acessoDoNivel } from '../plano/plano.limites.js'
import { StripeService } from './assinatura.stripe.js'
import { ehBrasil } from '../shared/utils/pais.js'
import { enviarPagamentoRecebido } from './assinatura.emails.js'

// MP_API_URL existe só para apontar os testes automatizados para um Mercado Pago falso.
const MP_API = process.env.MP_API_URL || 'https://api.mercadopago.com'

// Frontend usa HashRouter: a rota de retorno fica depois do "#".
// O Mercado Pago acrescenta "?preapproval_id=..." ao final dessa URL.
// Atenção: ele recusa "localhost" como back_url, mas aceita 127.0.0.1 (por isso o padrão de desenvolvimento).
function urlDeRetorno() {
    const base = (process.env.APP_URL || 'http://127.0.0.1:5173').replace(/\/+$/, '')
    return `${base}/#/assinatura/retorno`
}

// Erros do Mercado Pago chegam com mensagens técnicas em inglês; troca as mais comuns por algo acionável.
function traduzirErroMercadoPago(error, acao = 'iniciar o pagamento') {
    const mensagem = error?.message ?? ''

    // A assinatura foi criada por outra conta do Mercado Pago (ex.: criada com credenciais de teste e o servidor agora usa as de produção).
    if (mensagem.includes('not authorized')) {
        return new AppError('O Mercado Pago não autorizou esta operação: a assinatura pertence a outra conta (credenciais diferentes das atuais). Fale com o suporte.', 502)
    }

    if (mensagem.includes('payer and collector must be real or test users')) {
        const dica = process.env.NODE_ENV === 'production'
            ? ''
            : ' No ambiente de teste, defina MP_TEST_PAYER_EMAIL no .env com o e-mail de um usuário comprador de teste.'
        return new AppError(`O e-mail do pagador não corresponde a uma conta do Mercado Pago.${dica}`, 400)
    }

    if (mensagem.includes('back_url')) {
        return new AppError('URL de retorno do Mercado Pago inválida. Confira a variável APP_URL no .env.', 500)
    }

    return new AppError(`Não foi possível ${acao} no Mercado Pago: ${mensagem || 'erro desconhecido'}`, 502)
}

async function buscarNoMercadoPago(caminho) {
    const response = await fetch(`${MP_API}${caminho}`, {
        headers: { Authorization: `Bearer ${process.env.MP_ACCESS_TOKEN}` },
    })

    if (!response.ok) {
        throw new AppError(`Não foi possível consultar o Mercado Pago (${response.status})`, 502)
    }

    return await response.json()
}

// Chamada com corpo/idempotência (criar e cancelar pagamentos). Em caso de erro, a mensagem inclui o detalhe que o Mercado Pago envia.
async function chamarMercadoPago(metodo, caminho, { corpo, idempotencyKey } = {}) {
    const resposta = await fetch(`${MP_API}${caminho}`, {
        method: metodo,
        headers: {
            Authorization: `Bearer ${process.env.MP_ACCESS_TOKEN}`,
            'Content-Type': 'application/json',
            ...(idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : {}),
        },
        body: corpo ? JSON.stringify(corpo) : undefined,
        signal: AbortSignal.timeout(15000),
    })

    const dados = await resposta.json().catch(() => ({}))
    if (!resposta.ok) {
        const detalhes = Array.isArray(dados.cause) ? dados.cause.map((c) => c.description).filter(Boolean) : []
        const erro = new Error([dados.message, ...detalhes].filter(Boolean).join(' — ') || `HTTP ${resposta.status}`)
        erro.status = resposta.status
        throw erro
    }

    return dados
}

// Pix avulso: quanto tempo o QR Code vale e quantos dias de acesso cada pagamento libera.
export const PIX_VALIDADE_MINUTOS = 60
export const PIX_DIAS_DE_ACESSO = 30

// O Mercado Pago quer a expiração com fuso, no formato 2026-09-28T10:00:00.000-03:00 (horário de Brasília).
function expiracaoComFuso(data) {
    return new Date(data.getTime() - 3 * 60 * 60 * 1000).toISOString().replace('Z', '-03:00')
}

function dataBR(data) {
    return new Date(data).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })
}

// Situação do Pix no Mercado Pago -> situação interna. QR Code vencido chega como "cancelled" com detalhe "expired".
function situacaoDoPix(payment) {
    switch (payment.status) {
        case 'approved':
            return 'aprovado'
        case 'rejected':
            return 'rejeitado'
        case 'cancelled':
            return payment.status_detail === 'expired' ? 'expirado' : 'cancelado'
        default:
            return 'pendente'
    }
}

function pagamentoParaDTO(pagamento) {
    if (!pagamento) return null
    return {
        id: pagamento._id,
        status: pagamento.status,
        valor: pagamento.valor,
        descontoIndicacao: pagamento.descontoIndicacao ?? 0,
        qrCode: pagamento.qrCode,
        qrCodeBase64: pagamento.qrCodeBase64,
        expiraEm: pagamento.expiraEm,
        aprovadoEm: pagamento.aprovadoEm,
        planoId: pagamento.planoId,
    }
}

// "AAAA-MM-DD" (calendário de Brasília) do pagamento manual: o instante gravado (meio-dia) e o intervalo do dia inteiro.
export function dataDoPagamentoManual(texto, agora = new Date()) {
    const hoje = agora.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
    const valida = /^\d{4}-\d{2}-\d{2}$/.test(texto ?? '')
    const meioDia = new Date(`${texto}T12:00:00-03:00`)
    if (!valida || Number.isNaN(meioDia.getTime()) || meioDia.toISOString().slice(0, 10) !== texto) {
        throw new AppError('Informe a data do pagamento', 400)
    }
    if (texto > hoje) {
        throw new AppError('A data do pagamento não pode ser no futuro', 400)
    }
    const inicio = new Date(`${texto}T00:00:00-03:00`)
    return { instante: meioDia, dia: { $gte: inicio, $lt: new Date(inicio.getTime() + 24 * 60 * 60 * 1000) } }
}

// Dias de tolerância para quem está com o pagamento em atraso antes de perder o acesso.
export const DIAS_DE_TOLERANCIA = 3

const DIA_EM_MS = 24 * 60 * 60 * 1000

function fimDaTolerancia(inicioDoAtraso) {
    return new Date(new Date(inicioDoAtraso).getTime() + DIAS_DE_TOLERANCIA * DIA_EM_MS)
}

const MOTIVO_PIX_VENCIDO = 'O período pago por Pix terminou. Renove o pagamento para continuar usando o sistema.'

// Regra de bloqueio do sistema. Só olha datas e status, sem gravar nada.
//  - trial: acesso até o fim do teste
//  - pendente: quem clicou em "assinar" durante o teste continua no teste até ele acabar
//  - ativa: acesso liberado (se foi paga por Pix, até o fim do período pago mais a tolerância)
//  - cancelada: acesso até o fim do período que já foi pago (proximaCobranca)
//  - inadimplente: tolerância de alguns dias a partir do atraso
//  - expirada: bloqueado
export function avaliarAcesso(assinatura, agora = new Date()) {
    if (!assinatura) {
        return { liberado: false, motivo: 'Esta clínica não possui assinatura. Entre em contato com o suporte.', ate: null }
    }

    if (assinatura.acessoRevogado) {
        return { liberado: false, motivo: 'O acesso desta clínica foi revogado pelo suporte. Entre em contato para regularizar.', ate: null }
    }

    const noFuturo = (data) => !!data && new Date(data) > agora

    switch (assinatura.status) {
        case 'ativa':
            // Pix não renova sozinho: vale até proximaCobranca e, depois disso, é preciso pagar de novo dentro da tolerância.
            if (assinatura.cobranca === 'pix') {
                if (noFuturo(assinatura.proximaCobranca)) return { liberado: true, motivo: null, ate: assinatura.proximaCobranca }
                return assinatura.proximaCobranca && noFuturo(fimDaTolerancia(assinatura.proximaCobranca))
                    ? { liberado: true, motivo: null, ate: fimDaTolerancia(assinatura.proximaCobranca) }
                    : { liberado: false, motivo: MOTIVO_PIX_VENCIDO, ate: null }
            }
            return { liberado: true, motivo: null, ate: null }

        case 'trial':
            return noFuturo(assinatura.dataFimTrial)
                ? { liberado: true, motivo: null, ate: assinatura.dataFimTrial }
                : { liberado: false, motivo: 'O período de teste terminou. Assine um plano para continuar usando o sistema.', ate: null }

        case 'pendente':
            return noFuturo(assinatura.dataFimTrial)
                ? { liberado: true, motivo: null, ate: assinatura.dataFimTrial }
                : { liberado: false, motivo: 'Estamos aguardando a confirmação do seu pagamento. O acesso é liberado assim que ele for aprovado.', ate: null }

        case 'cancelada':
            return noFuturo(assinatura.proximaCobranca)
                ? { liberado: true, motivo: null, ate: assinatura.proximaCobranca }
                : { liberado: false, motivo: 'A assinatura foi cancelada. Assine novamente para voltar a usar o sistema.', ate: null }

        case 'inadimplente': {
            const desde = assinatura.inadimplenteDesde ?? assinatura.updatedAt ?? agora
            const limite = fimDaTolerancia(desde)
            if (limite > agora) return { liberado: true, motivo: null, ate: limite }
            return {
                liberado: false,
                motivo: assinatura.cobranca === 'pix' ? MOTIVO_PIX_VENCIDO : 'Não conseguimos processar o pagamento da assinatura. Regularize para voltar a usar o sistema.',
                ate: null,
            }
        }

        default:
            return { liberado: false, motivo: 'A assinatura está inativa. Assine um plano para continuar usando o sistema.', ate: null }
    }
}

// O que a clínica pode usar agora (ver plano.limites.js). Só fica bloqueada de vez com o acesso revogado pelo suporte
// (ou sem assinatura); sem plano pago valendo, cai no plano Grátis em vez de perder o sistema.
//  - teste e pagamento aguardando confirmação no teste: tudo liberado (nível "pro");
//  - plano pago valendo: o nível do plano ("basic", "pro" ou "rede");
//  - o resto (teste acabou, pagamento vencido, cancelada): "gratis".
export function acessoDaClinica(assinatura, agora = new Date()) {
    const avaliacao = avaliarAcesso(assinatura, agora)
    if (!assinatura || assinatura.acessoRevogado) {
        return { ...avaliacao, bloqueado: true, ...acessoDoNivel('gratis') }
    }
    let nivel = 'gratis'
    if (avaliacao.liberado) {
        const emTeste = ['trial', 'pendente'].includes(assinatura.status)
        nivel = emTeste ? 'pro' : assinatura.planoId?.nivel ?? 'pro'
    }
    return { ...avaliacao, bloqueado: false, ...acessoDoNivel(nivel) }
}

// Checkout que nunca foi pago (desistência, ou recusado/cancelado pelo Mercado Pago): a clínica volta ao plano gratuito,
// em teste se ainda houver prazo, senão expirada. Não há período pago, então não sobra acesso extra.
async function voltarAoGratuito(assinatura) {
    const planoGratis = await PlanoModel.findOne({ tipo: 'gratis', ativo: true })
    const testeVigente = !!assinatura.dataFimTrial && assinatura.dataFimTrial > new Date()

    assinatura.status = testeVigente ? 'trial' : 'expirada'
    if (planoGratis) assinatura.planoId = planoGratis._id
    assinatura.mercadoPagoPreapprovalId = null
    assinatura.inadimplenteDesde = null
    return assinatura
}

// Traduz o estado da assinatura recorrente do Mercado Pago para o estado interno.
// "nuncaPagou" (sem proximaCobranca) separa quem só tentou assinar de quem já teve um período pago:
// só o segundo pode ficar "em atraso" ou "cancelada com acesso".
export async function aplicarStatusPreapproval(assinatura, preapproval) {
    const nuncaPagou = !assinatura.proximaCobranca

    if (preapproval.status === 'authorized') {
        assinatura.status = 'ativa'
        assinatura.cobranca = 'recorrente'
        assinatura.inadimplenteDesde = null
        if (preapproval.next_payment_date) assinatura.proximaCobranca = new Date(preapproval.next_payment_date)
    } else if (preapproval.status === 'cancelled') {
        if (nuncaPagou && ['pendente', 'inadimplente'].includes(assinatura.status)) {
            await voltarAoGratuito(assinatura)
        } else {
            // Mantém proximaCobranca: é até quando o cliente já pagou e ainda tem acesso.
            assinatura.status = 'cancelada'
        }
    } else if (preapproval.status === 'paused') {
        // Primeira cobrança que não passou: continua pendente (o cliente pode tentar de novo ou desistir).
        if (!(nuncaPagou && assinatura.status === 'pendente')) {
            if (assinatura.status !== 'inadimplente') assinatura.inadimplenteDesde = new Date()
            assinatura.status = 'inadimplente'
        }
    }

    return assinatura
}

// Assinatura no cartão agendada para depois do período do Pix. Autorizada no Mercado Pago, ela vira a cobrança da
// clínica (a primeira parcela cai no dia em que o Pix venceria); cancelada, é só descartada e o Pix segue como estava.
export function aplicarCartaoAgendado(assinatura, preapproval) {
    if (preapproval.status === 'authorized') {
        assinatura.mercadoPagoPreapprovalId = preapproval.id
        assinatura.cartaoAgendadoPreapprovalId = null
        assinatura.status = 'ativa'
        assinatura.cobranca = 'recorrente'
        assinatura.inadimplenteDesde = null
        if (preapproval.next_payment_date) assinatura.proximaCobranca = new Date(preapproval.next_payment_date)
    } else if (preapproval.status === 'cancelled') {
        assinatura.cartaoAgendadoPreapprovalId = null
    }
    return assinatura
}

// Mensalidade da clínica neste plano: o preço travado de quem já assinava antes de um aumento (nunca mais que o
// preço atual), ou o preço do plano. Trocar de plano cobra o preço do plano novo.
export function precoDaAssinatura(assinatura, plano) {
    const travado = assinatura?.precoTravado
    if (travado?.valor != null && String(travado.planoId) === String(plano._id)) return Math.min(travado.valor, plano.preco)
    return plano.preco
}

// Corpo da assinatura recorrente no Mercado Pago. inicio: primeira cobrança numa data futura (troca do Pix para o cartão).
export function corpoDaAssinaturaNoCartao({ assinatura, plano, emailPagador, inicio = null }) {
    const body = {
        reason: `Assinatura Sonelia - ${plano.nome}`,
        external_reference: assinatura._id.toString(),
        // No ambiente de teste do Mercado Pago o pagador precisa ser um usuário de teste (comprador).
        // MP_TEST_PAYER_EMAIL permite testar sem mudar o e-mail da clínica; em produção fica vazio.
        payer_email: process.env.MP_TEST_PAYER_EMAIL || emailPagador,
        auto_recurring: {
            frequency: 1,
            frequency_type: 'months',
            transaction_amount: precoDaAssinatura(assinatura, plano),
            currency_id: 'BRL',
            ...(inicio ? { start_date: new Date(inicio).toISOString() } : {}),
        },
        back_url: urlDeRetorno(),
    }

    // Só há como o Mercado Pago avisar (webhook) se o backend estiver em uma URL pública.
    if (process.env.APP_URL_BACKEND) {
        body.notification_url = `${process.env.APP_URL_BACKEND.replace(/\/+$/, '')}/api/assinaturas/webhook`
    }
    return body
}

export const AssinaturaService = {

    async criarAssinaturaTrial(tenantId) {
        const planoGratis = await PlanoModel.findOne({ tipo: 'gratis', ativo: true })
        if (!planoGratis) {
            throw new AppError('Plano gratuito não configurado', 500)
        }

        const dataInicio = new Date()
        const dataFimTrial = new Date(dataInicio)
        dataFimTrial.setDate(dataFimTrial.getDate() + (planoGratis.duracaoDiasTrial || 3))

        return await AssinaturaModel.create({
            tenantId,
            planoId: planoGratis._id,
            status: 'trial',
            dataInicio,
            dataFimTrial,
        })
    },

    async obterAssinaturaAtual(tenantId) {
        let assinatura = await AssinaturaModel.findOne({ tenantId }).sort({ createdAt: -1 }).populate('planoId')

        // Clínica sem registro de assinatura (apagado à mão, ou conta anterior ao plano gratuito): recria como "expirada",
        // sem conceder um novo período de teste, para que ela consiga escolher um plano e assinar.
        if (!assinatura) {
            const planoGratis = await PlanoModel.findOne({ tipo: 'gratis', ativo: true })
            if (!planoGratis) {
                throw new AppError('Plano gratuito não configurado', 500)
            }

            const agora = new Date()
            await AssinaturaModel.findOneAndUpdate(
                { tenantId },
                { $setOnInsert: { planoId: planoGratis._id, status: 'expirada', dataInicio: agora, dataFimTrial: agora } },
                { upsert: true }
            )
            assinatura = await AssinaturaModel.findOne({ tenantId }).sort({ createdAt: -1 }).populate('planoId')
        }

        // Teste que passou do prazo vira "expirada" na primeira consulta depois do vencimento.
        if (assinatura.status === 'trial' && assinatura.dataFimTrial && assinatura.dataFimTrial < new Date()) {
            assinatura.status = 'expirada'
            await assinatura.save()
        }

        // Período pago por Pix que passou do prazo fica "em atraso" desde o vencimento: a tolerância vale até o bloqueio.
        if (assinatura.status === 'ativa' && assinatura.cobranca === 'pix' && assinatura.proximaCobranca && assinatura.proximaCobranca < new Date()) {
            assinatura.status = 'inadimplente'
            assinatura.inadimplenteDesde = assinatura.proximaCobranca
            await assinatura.save()
        }

        return assinatura
    },

    async verificarAcesso(tenantId) {
        const assinatura = await AssinaturaModel.findOne({ tenantId }).sort({ createdAt: -1 }).populate('planoId', 'nivel')
        return acessoDaClinica(assinatura)
    },

    // Cancela a cobrança recorrente no Mercado Pago. O cliente mantém o acesso até o fim do período já pago.
    // Se ainda não tinha pago nada (checkout pendente), volta ao teste em vez de ficar sem nada.
    async cancelarAssinatura(tenantId) {
        const assinatura = await AssinaturaModel.findOne({ tenantId }).sort({ createdAt: -1 })
        if (assinatura?.cobranca === 'stripe' && assinatura.stripeSubscriptionId) {
            await StripeService.cancelar(assinatura)
            return await this.obterAssinaturaAtual(tenantId)
        }
        if (assinatura?.status === 'ativa' && assinatura.cobranca === 'pix') {
            throw new AppError(`Assinaturas pagas por Pix não renovam sozinhas, então não há o que cancelar. O acesso continua até ${dataBR(assinatura.proximaCobranca)}.`, 400)
        }
        if (!assinatura || !['ativa', 'pendente', 'inadimplente'].includes(assinatura.status) || !assinatura.mercadoPagoPreapprovalId) {
            throw new AppError('Não há uma assinatura paga para cancelar', 400)
        }

        try {
            await new PreApproval(getMpClient()).update({ id: assinatura.mercadoPagoPreapprovalId, body: { status: 'cancelled' } })
        } catch (error) {
            throw traduzirErroMercadoPago(error, 'cancelar a assinatura')
        }

        // Sem período pago (checkout pendente, ou "em atraso" de quem nunca chegou a pagar): desistir é voltar ao gratuito.
        if (assinatura.status === 'pendente' || (assinatura.status === 'inadimplente' && !assinatura.proximaCobranca)) {
            await voltarAoGratuito(assinatura)
        } else {
            assinatura.status = 'cancelada'
            assinatura.inadimplenteDesde = null
        }

        await assinatura.save()
        return await this.obterAssinaturaAtual(tenantId)
    },

    // Plano escolhido pelo cliente; sem escolha, mantém o plano pago que a assinatura já tem (ex.: "refazer pagamento")
    // ou, na falta dele, o plano pago ativo mais barato. O plano Individual só serve para quem não tem equipe.
    async escolherPlanoPago(assinatura, planoId) {
        // Mercado Pago é só para as clínicas do Brasil, com os planos em reais.
        const dono = await UserModel.findById(assinatura.tenantId, 'pais')
        if (!ehBrasil(dono?.pais)) {
            throw new AppError('Fora do Brasil o pagamento é pelo cartão internacional (Stripe).', 400)
        }
        const plano = await this.buscarPlanoPago(assinatura, planoId)
        if (plano.moeda === 'USD') throw new AppError('Plano não encontrado ou indisponível para assinatura', 404)
        await exigirCabeNoPlano(assinatura.tenantId, plano)
        return plano
    },

    async buscarPlanoPago(assinatura, planoId) {
        if (planoId) {
            const plano = mongoose.isValidObjectId(planoId)
                ? await PlanoModel.findOne({ _id: planoId, tipo: 'pago', ativo: true, moeda: { $ne: 'USD' } })
                : null
            if (!plano) {
                throw new AppError('Plano não encontrado ou indisponível para assinatura', 404)
            }
            return plano
        }

        const atual = assinatura.planoId
        if (atual?.tipo === 'pago' && atual.ativo) return atual

        const plano = await PlanoModel.findOne({ tipo: 'pago', ativo: true, moeda: { $ne: 'USD' } }).sort({ preco: 1 })
        if (!plano) {
            throw new AppError('Plano pago não configurado', 500)
        }
        return plano
    },

    async iniciarCheckoutPago(tenantId, planoId) {
        const admin = await UserModel.findById(tenantId)
        if (!admin) {
            throw new AppError('Clínica não encontrada', 404)
        }

        const assinatura = await this.obterAssinaturaAtual(tenantId)
        if (assinatura.status === 'ativa') {
            if (assinatura.cobranca === 'pix') {
                return await this.agendarCartaoAposPix(assinatura, admin, planoId)
            }
            throw new AppError('Esta clínica já possui uma assinatura ativa. Para trocar de plano, cancele a assinatura atual antes.', 409)
        }

        const planoPago = await this.escolherPlanoPago(assinatura, planoId)
        const body = corpoDaAssinaturaNoCartao({ assinatura, plano: planoPago, emailPagador: admin.email })

        let result
        try {
            result = await new PreApproval(getMpClient()).create({ body })
        } catch (error) {
            throw traduzirErroMercadoPago(error)
        }

        // Quem estava inadimplente ainda tem uma cobrança recorrente pausada no Mercado Pago; ela é encerrada
        // para não ficar uma assinatura antiga viva ao lado da nova (falhas aqui não impedem a nova assinatura).
        if (assinatura.status === 'inadimplente' && assinatura.mercadoPagoPreapprovalId) {
            await new PreApproval(getMpClient())
                .update({ id: assinatura.mercadoPagoPreapprovalId, body: { status: 'cancelled' } })
                .catch(() => null)
        }

        assinatura.planoId = planoPago._id
        assinatura.status = 'pendente'
        assinatura.inadimplenteDesde = null
        // Um novo checkout começa sem período pago: se a primeira cobrança for recusada, não é "atraso" (ver aplicarStatusPreapproval).
        assinatura.proximaCobranca = null
        assinatura.mercadoPagoPreapprovalId = result.id
        await assinatura.save()

        return { url: result.init_point }
    },

    // Quem paga por Pix pode passar para o cartão sem perder os dias já pagos: a assinatura no cartão é criada com a
    // primeira cobrança no dia em que o Pix vence. Até o checkout ser concluído, nada muda na assinatura atual.
    async agendarCartaoAposPix(assinatura, admin, planoId) {
        const planoAtual = assinatura.planoId
        if (planoId && String(planoId) !== String(planoAtual?._id)) {
            throw new AppError(`Para trocar de plano, aguarde o fim do período pago por Pix (${dataBR(assinatura.proximaCobranca)}). Agora dá para passar o plano atual para o cartão.`, 409)
        }
        if (planoAtual?.tipo !== 'pago' || !planoAtual.ativo) {
            throw new AppError('Este plano não está mais disponível no cartão. Escolha outro quando o período do Pix acabar.', 409)
        }

        const body = corpoDaAssinaturaNoCartao({ assinatura, plano: planoAtual, emailPagador: admin.email, inicio: assinatura.proximaCobranca })

        let result
        try {
            result = await new PreApproval(getMpClient()).create({ body })
        } catch (error) {
            throw traduzirErroMercadoPago(error)
        }

        // Uma tentativa anterior que não foi concluída é descartada (só pode haver uma troca em andamento).
        if (assinatura.cartaoAgendadoPreapprovalId) {
            await new PreApproval(getMpClient())
                .update({ id: assinatura.cartaoAgendadoPreapprovalId, body: { status: 'cancelled' } })
                .catch(() => null)
        }

        assinatura.cartaoAgendadoPreapprovalId = result.id
        await assinatura.save()
        return { url: result.init_point }
    },

    // Consulta o Mercado Pago e atualiza o status. Usa o id guardado no banco (nunca um id vindo do cliente),
    // então serve tanto para a volta do checkout quanto para o botão "verificar pagamento".
    async sincronizarAssinatura(tenantId) {
        const assinatura = await AssinaturaModel.findOne({ tenantId }).sort({ createdAt: -1 })
        if (!assinatura) {
            throw new AppError('Assinatura não encontrada', 404)
        }

        if (assinatura.cartaoAgendadoPreapprovalId) {
            const agendado = await buscarNoMercadoPago(`/preapproval/${assinatura.cartaoAgendadoPreapprovalId}`)
            aplicarCartaoAgendado(assinatura, agendado)
            await assinatura.save()
        }

        if (assinatura.mercadoPagoPreapprovalId) {
            const preapproval = await buscarNoMercadoPago(`/preapproval/${assinatura.mercadoPagoPreapprovalId}`)
            await aplicarStatusPreapproval(assinatura, preapproval)
            await assinatura.save()
        }

        return await this.obterAssinaturaAtual(tenantId)
    },

    // Gera um Pix (QR Code + "copia e cola") para pagar um período de acesso do plano escolhido.
    async iniciarPagamentoPix(tenantId, planoId, documento) {
        const admin = await UserModel.findById(tenantId)
        if (!admin) {
            throw new AppError('Clínica não encontrada', 404)
        }

        const pagador = interpretarDocumento(documento)
        if (!pagador) {
            throw new AppError('Informe um CPF ou CNPJ válido de quem vai pagar o Pix', 400)
        }

        // Se um Pix anterior foi pago e ainda não foi confirmado, confirma antes de gerar outro.
        await this.confirmarPixPendente(tenantId).catch(() => null)
        const assinatura = await this.obterAssinaturaAtual(tenantId)

        if (assinatura.status === 'ativa' && assinatura.cobranca !== 'pix') {
            throw new AppError('Sua assinatura no cartão está ativa e renova sozinha. Para pagar por Pix, cancele a assinatura no cartão antes.', 409)
        }
        if (assinatura.status === 'pendente') {
            throw new AppError('Há um pagamento no cartão aguardando confirmação. Conclua ou desista dele antes de pagar por Pix.', 409)
        }

        const plano = await this.escolherPlanoPago(assinatura, planoId)
        if (assinatura.status === 'ativa' && String(assinatura.planoId?._id ?? assinatura.planoId) !== String(plano._id)) {
            throw new AppError('Para trocar de plano, aguarde o fim do período já pago. Por enquanto você pode renovar o plano atual.', 409)
        }

        // Só um Pix pendente por clínica: os anteriores são cancelados.
        const antigos = await PagamentoModel.find({ tenantId, status: 'pendente' })
        for (const antigo of antigos) {
            await chamarMercadoPago('PUT', `/v1/payments/${antigo.mercadoPagoPaymentId}`, { corpo: { status: 'cancelled' } }).catch(() => null)
            antigo.status = 'cancelado'
            await antigo.save()
        }

        // Descontos de indicação guardados (somados): o Pix já sai com o valor menor. Só são gastos quando este Pix for pago.
        const mensalidade = precoDaAssinatura(assinatura, plano)
        const { indicacoes: creditos, total: desconto } = await IndicacaoService.descontosDisponiveis(tenantId, mensalidade)
        const valor = mensalidade - desconto

        // O crédito cobre a mensalidade inteira: não há Pix a pagar, o período é liberado na hora.
        if (valor <= 0) {
            const pagamento = await PagamentoModel.create({
                tenantId,
                assinaturaId: assinatura._id,
                planoId: plano._id,
                metodo: 'credito',
                mercadoPagoPaymentId: `credito-${randomUUID()}`,
                status: 'aprovado',
                aprovadoEm: new Date(),
                valor: 0,
                descontoIndicacao: desconto,
                indicacaoIds: creditos.map((c) => c._id),
            })
            await IndicacaoService.usar(pagamento.indicacaoIds, pagamento._id)
            await this.liberarAcessoPix(pagamento)
            return pagamentoParaDTO(pagamento)
        }

        const expiraEm = new Date(Date.now() + PIX_VALIDADE_MINUTOS * 60 * 1000)
        const corpo = {
            transaction_amount: valor,
            description: `Assinatura Sonelia - ${plano.nome} (${PIX_DIAS_DE_ACESSO} dias)${desconto ? ' - desconto de indicação' : ''}`,
            payment_method_id: 'pix',
            date_of_expiration: expiracaoComFuso(expiraEm),
            external_reference: assinatura._id.toString(),
            // No ambiente de teste o pagador precisa ser um usuário de teste; em produção MP_TEST_PAYER_EMAIL fica vazio.
            payer: {
                email: process.env.MP_TEST_PAYER_EMAIL || admin.email,
                identification: { type: pagador.tipo, number: pagador.numero },
            },
        }
        if (process.env.APP_URL_BACKEND) {
            corpo.notification_url = `${process.env.APP_URL_BACKEND.replace(/\/+$/, '')}/api/assinaturas/webhook`
        }

        let payment
        try {
            payment = await chamarMercadoPago('POST', '/v1/payments', { corpo, idempotencyKey: randomUUID() })
        } catch (error) {
            throw traduzirErroMercadoPago(error, 'gerar o Pix')
        }

        const dados = payment.point_of_interaction?.transaction_data
        if (!dados?.qr_code) {
            await chamarMercadoPago('PUT', `/v1/payments/${payment.id}`, { corpo: { status: 'cancelled' } }).catch(() => null)
            throw new AppError('O Mercado Pago não devolveu o QR Code do Pix. Verifique se a conta tem uma chave Pix cadastrada.', 502)
        }

        const pagamento = await PagamentoModel.create({
            tenantId,
            assinaturaId: assinatura._id,
            planoId: plano._id,
            mercadoPagoPaymentId: String(payment.id),
            valor,
            descontoIndicacao: desconto,
            indicacaoIds: creditos.map((c) => c._id),
            qrCode: dados.qr_code,
            qrCodeBase64: dados.qr_code_base64 ?? null,
            ticketUrl: dados.ticket_url ?? null,
            expiraEm: payment.date_of_expiration ? new Date(payment.date_of_expiration) : expiraEm,
        })

        return pagamentoParaDTO(pagamento)
    },

    // Pergunta ao Mercado Pago pelo Pix pendente da clínica (o id vem do banco, nunca do cliente).
    // É chamada pela janela do Pix, ao abrir a assinatura e ao gerar outro Pix: assim quem paga depois de fechar a janela
    // é liberado mesmo que o aviso (webhook) do Mercado Pago não chegue.
    async confirmarPixPendente(tenantId) {
        const pendente = await PagamentoModel.findOne({ tenantId, status: 'pendente' }).sort({ createdAt: -1 })
        if (!pendente) return

        const payment = await buscarNoMercadoPago(`/v1/payments/${pendente.mercadoPagoPaymentId}`)
        await this.aplicarPagamentoPix(pendente, payment)

        // Se o Mercado Pago ainda não marcou como vencido, o prazo local decide.
        const atualizado = await PagamentoModel.findById(pendente._id)
        if (atualizado.status === 'pendente' && atualizado.expiraEm && atualizado.expiraEm < new Date()) {
            atualizado.status = 'expirado'
            await atualizado.save()
        }
    },

    // Confirma o Pix pendente e devolve o pagamento mais recente com a assinatura atualizada.
    async sincronizarPix(tenantId) {
        await this.confirmarPixPendente(tenantId)

        const ultimo = await PagamentoModel.findOne({ tenantId }).sort({ createdAt: -1 })
        const assinatura = await this.obterAssinaturaAtual(tenantId)
        return { pagamento: pagamentoParaDTO(ultimo), assinatura }
    },

    // Aplica o que o Mercado Pago informou sobre o Pix. Serve para o webhook e para a consulta da tela.
    async aplicarPagamentoPix(pagamento, payment) {
        const situacao = situacaoDoPix(payment)

        if (situacao !== 'aprovado') {
            if (pagamento.status === 'pendente' && situacao !== 'pendente') {
                pagamento.status = situacao
                await pagamento.save()
            }
            return pagamento
        }

        // Só libera se o valor pago é o valor cobrado.
        if (Math.abs(Number(payment.transaction_amount) - pagamento.valor) > 0.005) return pagamento

        // Atômico: mesmo que webhook e consulta cheguem juntos, só um deles consegue marcar como aprovado (e estender o acesso).
        const aprovado = await PagamentoModel.findOneAndUpdate(
            { _id: pagamento._id, status: { $ne: 'aprovado' } },
            { $set: { status: 'aprovado', aprovadoEm: new Date() } },
            { new: true }
        )
        if (!aprovado) return pagamento

        await this.liberarAcessoPix(aprovado)
        await IndicacaoService.liberarPeloPagamento(aprovado.tenantId, aprovado._id)
        await IndicacaoService.usar(aprovado.indicacaoIds, aprovado._id)
        return aprovado
    },

    // Estende o acesso em PIX_DIAS_DE_ACESSO dias, somando ao que ainda restar do período já pago.
    async liberarAcessoPix(pagamento, pagoEm = new Date()) {
        const assinatura = await AssinaturaModel.findById(pagamento.assinaturaId)
        if (!assinatura) return

        const temPeriodoPago = (['ativa', 'inadimplente'].includes(assinatura.status) && assinatura.cobranca === 'pix') || assinatura.status === 'cancelada'
        // Pago dentro da tolerância: o novo período conta do vencimento, senão os dias de atraso viram dias grátis.
        const base = temPeriodoPago && assinatura.proximaCobranca && avaliarAcesso(assinatura, pagoEm).liberado ? assinatura.proximaCobranca : pagoEm

        // Cobrança recorrente antiga (em atraso, pausada no Mercado Pago) é encerrada para não continuar cobrando ao lado do Pix.
        // "pendente" só chega aqui pelo pagamento manual: o checkout no cartão que ficou aberto é encerrado também.
        if (['inadimplente', 'pendente'].includes(assinatura.status) && assinatura.mercadoPagoPreapprovalId) {
            await new PreApproval(getMpClient())
                .update({ id: assinatura.mercadoPagoPreapprovalId, body: { status: 'cancelled' } })
                .catch(() => null)
        }
        if (['inadimplente', 'cancelada', 'pendente'].includes(assinatura.status)) {
            assinatura.mercadoPagoPreapprovalId = null
        }
        // Troca para o cartão iniciada e não concluída: com um novo Pix pago, ela é descartada para não cobrar
        // no cartão no meio do período que acabou de ser pago.
        if (assinatura.cartaoAgendadoPreapprovalId) {
            await new PreApproval(getMpClient())
                .update({ id: assinatura.cartaoAgendadoPreapprovalId, body: { status: 'cancelled' } })
                .catch(() => null)
            assinatura.cartaoAgendadoPreapprovalId = null
        }

        assinatura.planoId = pagamento.planoId
        assinatura.status = 'ativa'
        assinatura.cobranca = 'pix'
        assinatura.inadimplenteDesde = null
        assinatura.proximaCobranca = new Date(base.getTime() + PIX_DIAS_DE_ACESSO * DIA_EM_MS)
        await assinatura.save()
        await enviarPagamentoRecebido(assinatura)
    },

    // Pix que a clínica mandou direto para a chave do dono da plataforma: o super_admin confirma com a data e o valor.
    // Vale como um Pix pago no sistema (30 dias, somados ao que ainda restar), entra na receita e libera indicação.
    async registrarPagamentoManual(tenantId, { dataPagamento, planoId, valor } = {}) {
        const pagoEm = dataDoPagamentoManual(dataPagamento)
        const quantia = Number(valor)
        if (!Number.isFinite(quantia) || quantia <= 0) {
            throw new AppError('Informe o valor recebido', 400)
        }

        // Se a clínica também pagou um Pix gerado no sistema, ele é confirmado antes.
        await this.confirmarPixPendente(tenantId).catch(() => null)
        const assinatura = await this.obterAssinaturaAtual(tenantId)

        if (['recorrente', 'stripe'].includes(assinatura.cobranca) && assinatura.status === 'ativa') {
            throw new AppError('A assinatura no cartão está ativa e cobra sozinha. Para receber por Pix, a clínica precisa cancelar o cartão antes.', 409)
        }
        if (assinatura.cobranca === 'stripe' && assinatura.status === 'inadimplente') {
            throw new AppError('A cobrança no cartão internacional ainda está aberta. Peça para a clínica cancelar o cartão antes.', 409)
        }

        const plano = mongoose.isValidObjectId(planoId)
            ? await PlanoModel.findOne({ _id: planoId, tipo: 'pago', ativo: true, moeda: { $ne: 'USD' } })
            : null
        if (!plano) {
            throw new AppError('Plano não encontrado ou inativo', 404)
        }

        // O mesmo dia só entra uma vez, para um clique repetido não dar 60 dias.
        const repetido = await PagamentoModel.exists({ tenantId, metodo: 'pix_manual', status: 'aprovado', aprovadoEm: pagoEm.dia })
        if (repetido) {
            throw new AppError('Já existe um pagamento manual confirmado nesta data', 409)
        }

        // O QR Code que ficou aberto é cancelado, para a clínica não pagar duas vezes.
        const abertos = await PagamentoModel.find({ tenantId, status: 'pendente' })
        for (const aberto of abertos) {
            await chamarMercadoPago('PUT', `/v1/payments/${aberto.mercadoPagoPaymentId}`, { corpo: { status: 'cancelled' } }).catch(() => null)
            aberto.status = 'cancelado'
            await aberto.save()
        }

        const pagamento = await PagamentoModel.create({
            tenantId,
            assinaturaId: assinatura._id,
            planoId: plano._id,
            metodo: 'pix_manual',
            mercadoPagoPaymentId: `manual-${randomUUID()}`,
            status: 'aprovado',
            aprovadoEm: pagoEm.instante,
            valor: quantia,
        })
        await this.liberarAcessoPix(pagamento, pagoEm.instante)
        await IndicacaoService.liberarPeloPagamento(pagamento.tenantId, pagamento._id)
        return await this.obterAssinaturaAtual(tenantId)
    },

    async processarWebhookPreapproval(preapprovalId) {
        const assinatura = await AssinaturaModel.findOne({ mercadoPagoPreapprovalId: preapprovalId })
        if (!assinatura) {
            const comCartaoAgendado = await AssinaturaModel.findOne({ cartaoAgendadoPreapprovalId: preapprovalId })
            if (!comCartaoAgendado) return
            aplicarCartaoAgendado(comCartaoAgendado, await buscarNoMercadoPago(`/preapproval/${preapprovalId}`))
            await comCartaoAgendado.save()
            return
        }

        const preapproval = await buscarNoMercadoPago(`/preapproval/${preapprovalId}`)
        await aplicarStatusPreapproval(assinatura, preapproval)
        await assinatura.save()
    },

    // Cartão: a cobrança mensal no Mercado Pago tem valor fixo, então os descontos de indicação (somados, até o
    // valor da mensalidade) são devolvidos no mesmo cartão logo depois de a mensalidade ser aprovada.
    // O desconto é gravado no pagamento antes da devolução: assim o aviso de "devolvido" que o Mercado Pago manda
    // em seguida é reconhecido como nosso. Se a devolução falhar, tudo volta como estava.
    async devolverDescontoNoCartao(tenantId, pagamento, payment) {
        const valorCobrado = Number(payment.transaction_amount)
        const { indicacoes } = await IndicacaoService.descontosDisponiveis(tenantId, valorCobrado)
        const usados = await IndicacaoService.usar(indicacoes.map((i) => i._id), pagamento._id)
        if (!usados.length) return

        const total = usados.reduce((soma, i) => soma + i.valor, 0)
        await PagamentoModel.updateOne(
            { _id: pagamento._id },
            { $set: { descontoIndicacao: total, indicacaoIds: usados.map((i) => i._id), valor: valorCobrado - total } }
        )

        try {
            const devolucao = await chamarMercadoPago('POST', `/v1/payments/${payment.id}/refunds`, {
                corpo: { amount: total },
                idempotencyKey: `indicacao-${pagamento._id}`,
            })
            await PagamentoModel.updateOne({ _id: pagamento._id }, { $set: { devolucaoMercadoPagoId: String(devolucao.id ?? '') } })
        } catch (error) {
            console.error(`Falha ao devolver o desconto de indicação do pagamento ${payment.id}:`, error.message)
            await PagamentoModel.updateOne({ _id: pagamento._id }, { $set: { descontoIndicacao: 0, indicacaoIds: [], valor: valorCobrado } })
            await IndicacaoService.devolver(pagamento._id)
        }
    },

    async processarWebhookPayment(paymentId) {
        const payment = await buscarNoMercadoPago(`/v1/payments/${paymentId}`)

        // Dinheiro devolvido ao cliente (desistência em 7 dias) ou contestado no cartão: o pagamento deixa de contar
        // e o prêmio de indicação/comissão que ele liberou, se ainda não foi pago, volta a esperar.
        // Exceção: a devolução total feita por nós mesmos, quando o crédito de indicação cobriu a mensalidade inteira.
        if (['refunded', 'charged_back'].includes(payment.status)) {
            const nossa = payment.status === 'refunded'
                && await PagamentoModel.exists({ mercadoPagoPaymentId: String(payment.id), descontoIndicacao: { $gte: Number(payment.transaction_amount) } })
            if (nossa) return
            const pagamento = await PagamentoModel.findOneAndUpdate(
                { mercadoPagoPaymentId: String(payment.id), status: { $ne: 'devolvido' } },
                { $set: { status: 'devolvido' } }
            )
            if (pagamento) await IndicacaoService.cancelarPorPagamento(pagamento._id)
            return
        }

        // Pix avulso: identificado pelo id do pagamento que guardamos ao gerar o QR Code.
        if (payment.payment_method_id === 'pix') {
            const pagamento = await PagamentoModel.findOne({ mercadoPagoPaymentId: String(payment.id) })
            if (pagamento) await this.aplicarPagamentoPix(pagamento, payment)
            return
        }

        if (!payment.external_reference || !mongoose.isValidObjectId(payment.external_reference)) return

        const assinatura = await AssinaturaModel.findById(payment.external_reference)
        if (!assinatura) return

        if (payment.status === 'approved') {
            assinatura.status = 'ativa'
            assinatura.cobranca = 'recorrente'
            assinatura.inadimplenteDesde = null
            const proxima = new Date()
            proxima.setMonth(proxima.getMonth() + 1)
            assinatura.proximaCobranca = proxima

            // Registro da cobrança para a receita do painel do super_admin. O Mercado Pago pode reenviar o mesmo
            // aviso mais de uma vez; o upsert por mercadoPagoPaymentId garante que cada cobrança conte só uma vez.
            const registro = await PagamentoModel.findOneAndUpdate(
                { mercadoPagoPaymentId: String(payment.id) },
                {
                    $setOnInsert: {
                        tenantId: assinatura.tenantId,
                        assinaturaId: assinatura._id,
                        planoId: assinatura.planoId,
                        metodo: 'recorrente',
                        status: 'aprovado',
                        valor: payment.transaction_amount,
                        aprovadoEm: new Date(),
                    },
                },
                { upsert: true, returnDocument: 'after', includeResultMetadata: true }
            )

            // Só na primeira vez que esta cobrança chega (o aviso pode se repetir).
            // Mês pago inteiro com crédito (valor final zero) não conta como pagamento para quem indicou esta clínica.
            if (!registro.lastErrorObject?.updatedExisting) {
                await this.devolverDescontoNoCartao(assinatura.tenantId, registro.value, payment)
                const final = await PagamentoModel.findById(registro.value._id, 'valor')
                if (final.valor > 0) await IndicacaoService.liberarPeloPagamento(assinatura.tenantId, registro.value._id)
                await enviarPagamentoRecebido(assinatura)
            }
        } else if (['rejected', 'cancelled'].includes(payment.status)) {
            // Primeiro pagamento recusado (nunca houve período pago): não é atraso. Continua pendente até o Mercado Pago
            // cancelar a assinatura (o aviso da assinatura devolve ao gratuito) ou o cliente tentar de novo/desistir.
            const primeiraTentativa = assinatura.status === 'pendente' && !assinatura.proximaCobranca
            if (!primeiraTentativa) {
                if (assinatura.status !== 'inadimplente') assinatura.inadimplenteDesde = new Date()
                assinatura.status = 'inadimplente'
            }
        }

        await assinatura.save()
    },
}
