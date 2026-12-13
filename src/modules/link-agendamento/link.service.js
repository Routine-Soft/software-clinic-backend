import crypto from 'node:crypto'
import mongoose from 'mongoose'
import AppError from '../../errors/AppError.js'
import ConfiguracaoModel from '../configuracao/configuracao.model.js'
import { ConfiguracaoService, horarioDoDia } from '../configuracao/configuracao.service.js'
import UserModel from '../user/user.model.js'
import ServicoModel from '../servico/servico.model.js'
import ProfissionalModel from '../profissional/profissional.model.js'
import SalaModel from '../sala/sala.model.js'
import PacienteModel from '../paciente/paciente.model.js'
import AgendaModel from '../agenda/agenda.model.js'
import { AcompanhamentoService } from '../paciente/acompanhamento.service.js'
import { ehBrasil } from '../shared/utils/pais.js'
import ReservaModel from './reserva.model.js'
import { cifrar, decifrar } from './cripto.js'
import { chamarMercadoPago, erroDoMercadoPago, pagamentoDaOrder } from './mercadopago.js'

// Quanto tempo o horário fica segurado esperando o pagamento (e quanto vale o QR Code do Pix).
export const MINUTOS_PARA_PAGAR = 30
// O link mostra horários até 3 meses à frente.
const DIAS_A_FRENTE = 92
const DURACOES = [15, 20, 30, 40, 45, 50, 60, 90, 120]

const DATA = /^\d{4}-\d{2}-\d{2}$/
const soNumeros = (valor) => String(valor ?? '').replace(/\D/g, '')
const hojeEmBrasilia = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' })
const agoraEmBrasilia = () => new Date().toLocaleTimeString('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })
const minutos = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
const diaPuro = (iso) => new Date(`${iso}T00:00:00.000Z`)
const sobrepoe = (a, b) => a.horaInicio < b.horaFim && b.horaInicio < a.horaFim

function mascararTelefone(valor) {
    const d = soNumeros(valor).slice(0, 11)
    if (d.length <= 10) return d.replace(/^(\d{2})(\d{4})(\d{0,4}).*/, '($1) $2-$3')
    return d.replace(/^(\d{2})(\d{5})(\d{0,4}).*/, '($1) $2-$3')
}

const mascararCpf = (cpf) => cpf.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4')
const emailValido = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email ?? ''))

function digitoVerificador(digitos, pesos) {
    const resto = digitos.reduce((total, digito, i) => total + digito * pesos[i], 0) % 11
    return resto < 2 ? 0 : 11 - resto
}

function cpfValido(valor) {
    const cpf = soNumeros(valor)
    if (cpf.length !== 11 || /^(\d)\1+$/.test(cpf)) return false
    const d = cpf.split('').map(Number)
    return digitoVerificador(d.slice(0, 9), [10, 9, 8, 7, 6, 5, 4, 3, 2]) === d[9]
        && digitoVerificador(d.slice(0, 10), [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]) === d[10]
}

// "Clínica Bem Estar" -> "clinica-bem-estar"
function slugDe(texto) {
    return String(texto ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'clinica'
}

// ====== Configuração (tela de Configurações da clínica) ======

function linkParaTela(doc) {
    const link = doc?.link ?? {}
    return {
        ativo: !!link.ativo,
        slug: link.slug ?? null,
        servicoIds: (link.servicoIds ?? []).map(String),
        profissionalIds: (link.profissionalIds ?? []).map(String),
        duracaoMinutos: link.duracaoMinutos ?? 50,
        mercadoPago: {
            conectado: !!(link.mercadoPago?.accessToken && link.mercadoPago?.publicKey),
            conta: link.mercadoPago?.conta ?? null,
            final: link.mercadoPago?.final ?? null,
        },
    }
}

// Primeiro uso: escolhe um endereço livre pelo nome da clínica ("clinica-bem-estar", "clinica-bem-estar-2"...).
async function garantirSlug(tenantId) {
    const doc = await ConfiguracaoModel.findOne({ tenantId }, 'link.slug').lean()
    if (doc?.link?.slug) return
    const dono = await UserModel.findById(tenantId, 'nomeEmpresa').lean()
    const base = slugDe(dono?.nomeEmpresa)
    for (let n = 1; n < 50; n += 1) {
        const slug = n === 1 ? base : `${base}-${n}`
        if (await ConfiguracaoModel.exists({ 'link.slug': slug })) continue
        try {
            await ConfiguracaoModel.updateOne({ tenantId }, { $set: { 'link.slug': slug } }, { upsert: true })
            return
        } catch (error) {
            if (error.code !== 11000) throw error
        }
    }
    throw new AppError('Não foi possível criar o endereço do link. Tente de novo.', 500)
}

export const LinkConfigService = {
    async obter(tenantId) {
        await garantirSlug(tenantId)
        return linkParaTela(await ConfiguracaoModel.findOne({ tenantId }).lean())
    },

    async salvar(tenantId, body = {}) {
        await garantirSlug(tenantId)
        const ids = (lista) => (Array.isArray(lista) ? lista : []).filter((id) => mongoose.isValidObjectId(id)).map(String)
        const servicoIds = [...new Set(ids(body.servicoIds))]
        const profissionalIds = [...new Set(ids(body.profissionalIds))]
        const duracaoMinutos = Number(body.duracaoMinutos)
        if (!DURACOES.includes(duracaoMinutos)) throw new AppError('Escolha a duração da consulta', 400)

        const [servicos, profissionais] = await Promise.all([
            ServicoModel.countDocuments({ tenantId, _id: { $in: servicoIds } }),
            ProfissionalModel.countDocuments({ tenantId, _id: { $in: profissionalIds } }),
        ])
        if (servicos !== servicoIds.length || profissionais !== profissionalIds.length) {
            throw new AppError('Serviço ou profissional não encontrado nesta clínica', 400)
        }

        const atual = await ConfiguracaoModel.findOne({ tenantId }).lean()
        const ativo = body.ativo === true
        if (ativo && !servicoIds.length) throw new AppError('Escolha ao menos um serviço para o link', 400)
        if (ativo && !(atual?.link?.mercadoPago?.accessToken)) {
            throw new AppError('Conecte a conta do Mercado Pago da clínica antes de ligar o link', 400)
        }

        await ConfiguracaoModel.updateOne(
            { tenantId },
            { $set: { 'link.ativo': ativo, 'link.servicoIds': servicoIds, 'link.profissionalIds': profissionalIds, 'link.duracaoMinutos': duracaoMinutos } },
            { upsert: true }
        )
        return await this.obter(tenantId)
    },

    // A dona cola o Access Token e a Public Key do painel do Mercado Pago. Confere na API antes de guardar.
    async conectarMercadoPago(tenantId, body = {}) {
        const accessToken = String(body.accessToken ?? '').trim()
        const publicKey = String(body.publicKey ?? '').trim()
        if (!/^(APP_USR|TEST)-/.test(accessToken) || accessToken.length < 30) {
            throw new AppError('Cole o Access Token do Mercado Pago (começa com APP_USR-)', 400)
        }
        if (!/^(APP_USR|TEST)-/.test(publicKey) || publicKey.length < 20) {
            throw new AppError('Cole a Public Key do Mercado Pago (começa com APP_USR-)', 400)
        }
        let conta
        try {
            conta = await chamarMercadoPago(accessToken, 'GET', '/users/me')
        } catch {
            throw new AppError('O Mercado Pago não aceitou este Access Token. Confira se copiou o de produção inteiro.', 400)
        }
        await ConfiguracaoModel.updateOne(
            { tenantId },
            {
                $set: {
                    'link.mercadoPago': {
                        accessToken: cifrar(accessToken),
                        publicKey,
                        conta: conta?.nickname || conta?.email || String(conta?.id ?? ''),
                        final: accessToken.slice(-4),
                    },
                },
            },
            { upsert: true }
        )
        return await this.obter(tenantId)
    },

    // Desconectar também desliga o link (sem conta, não há como receber).
    async desconectarMercadoPago(tenantId) {
        await ConfiguracaoModel.updateOne(
            { tenantId },
            { $set: { 'link.ativo': false, 'link.mercadoPago': { accessToken: null, publicKey: null, conta: null, final: null } } }
        )
        return await this.obter(tenantId)
    },
}

// ====== Página pública ======

// A clínica do link: só com o link ligado, a assinatura em dia e a conta do Mercado Pago conectada.
async function clinicaDoLink(slug) {
    const doc = await ConfiguracaoModel.findOne({ 'link.slug': String(slug ?? '').toLowerCase(), 'link.ativo': true }).lean()
    const token = decifrar(doc?.link?.mercadoPago?.accessToken)
    if (!doc || !token || !doc.link.mercadoPago.publicKey) {
        throw new AppError('Este link de agendamento não está disponível. Fale com a clínica.', 404)
    }
    const dono = await UserModel.findById(doc.tenantId, 'nomeEmpresa pais').lean()
    if (!dono || !ehBrasil(dono.pais)) throw new AppError('Este link de agendamento não está disponível. Fale com a clínica.', 404)
    return { tenantId: doc.tenantId, link: doc.link, accessToken: token, nome: dono.nomeEmpresa }
}

async function servicosDoLink(clinica) {
    // Só consultas avulsas: o pacote (mais de um atendimento) é vendido na clínica.
    const servicos = await ServicoModel.find({ tenantId: clinica.tenantId, _id: { $in: clinica.link.servicoIds ?? [] }, preco: { $gt: 0 }, atendimentos: { $not: { $gt: 1 } } }, 'nome preco')
        .collation({ locale: 'pt', strength: 1 }).sort({ nome: 1 }).lean()
    return servicos.map((s) => ({ _id: String(s._id), nome: s.nome, preco: s.preco }))
}

async function profissionaisDoLink(clinica) {
    const filtro = { tenantId: clinica.tenantId }
    if (clinica.link.profissionalIds?.length) filtro._id = { $in: clinica.link.profissionalIds }
    const lista = await ProfissionalModel.find(filtro, 'nome').sort({ nome: 1 }).lean()
    return lista.map((p) => ({ _id: String(p._id), nome: p.nome }))
}

// Dias sem atendimento daqui até o fim do calendário do link.
function diasFechados(horarios) {
    const [ano, mes, dia] = hojeEmBrasilia().split('-').map(Number)
    const fechados = []
    for (let i = 0; i <= DIAS_A_FRENTE; i += 1) {
        const iso = new Date(Date.UTC(ano, mes - 1, dia + i)).toISOString().slice(0, 10)
        if (!horarioDoDia(horarios, iso)?.aberto) fechados.push(iso)
    }
    return fechados
}

// Horários livres do dia: dentro do horário da clínica, com o profissional (ou algum deles) e uma sala livres.
// Ocupa: agendamento não cancelado e reserva do link ainda esperando pagamento.
async function horariosLivres(clinica, dataISO, profissionalId) {
    if (!DATA.test(dataISO ?? '')) throw new AppError('Escolha o dia', 400)
    const hoje = hojeEmBrasilia()
    if (dataISO < hoje) return []
    const horarios = await ConfiguracaoService.horarios(clinica.tenantId)
    const horario = horarioDoDia(horarios, dataISO)
    if (!horario?.aberto) return []

    const todos = await profissionaisDoLink(clinica)
    const candidatos = profissionalId ? todos.filter((p) => p._id === String(profissionalId)) : todos
    if (!candidatos.length) throw new AppError('Profissional não encontrado', 404)

    const data = diaPuro(dataISO)
    const [salas, agendas, reservas] = await Promise.all([
        SalaModel.find({ tenantId: clinica.tenantId }, '_id').lean(),
        AgendaModel.find({ tenantId: clinica.tenantId, data, status: { $ne: 'cancelado' } }, 'horaInicio horaFim profissionalId salaId').lean(),
        ReservaModel.find({ tenantId: clinica.tenantId, data, status: 'AGUARDANDO_PAGAMENTO', expiraEm: { $gt: new Date() } }, 'horaInicio horaFim profissionalId salaId').lean(),
    ])
    const ocupados = [...agendas, ...reservas]
    const duracao = clinica.link.duracaoMinutos ?? 50
    const agora = dataISO === hoje ? agoraEmBrasilia() : null

    const livres = []
    for (let m = minutos(horario.inicio); m + duracao <= minutos(horario.fim); m += duracao) {
        const slot = { horaInicio: hhmm(m), horaFim: hhmm(m + duracao) }
        if (agora && slot.horaInicio <= agora) continue
        const conflitos = ocupados.filter((o) => sobrepoe(o, slot))
        const profissionais = candidatos.filter((p) => !conflitos.some((o) => String(o.profissionalId) === p._id)).map((p) => p._id)
        const sala = salas.find((s) => !conflitos.some((o) => String(o.salaId) === String(s._id)))
        if (profissionais.length && sala) livres.push({ ...slot, profissionalIds: profissionais, salaId: String(sala._id) })
    }
    return livres
}

export const LinkPublicoService = {
    async catalogo(slug) {
        const clinica = await clinicaDoLink(slug)
        const [servicos, profissionais, horarios] = await Promise.all([
            servicosDoLink(clinica),
            profissionaisDoLink(clinica),
            ConfiguracaoService.horarios(clinica.tenantId),
        ])
        return {
            clinica: { nome: clinica.nome },
            servicos,
            profissionais,
            duracaoMinutos: clinica.link.duracaoMinutos ?? 50,
            diasFechados: diasFechados(horarios),
            diasAFrente: DIAS_A_FRENTE,
            minutosParaPagar: MINUTOS_PARA_PAGAR,
            publicKey: clinica.link.mercadoPago.publicKey,
        }
    },

    async horarios(slug, { data, profissionalId } = {}) {
        const clinica = await clinicaDoLink(slug)
        const livres = await horariosLivres(clinica, data, profissionalId || null)
        return livres.map(({ horaInicio, horaFim }) => ({ horaInicio, horaFim }))
    },

    async criarReserva(slug, body = {}) {
        const clinica = await clinicaDoLink(slug)

        const servico = (await servicosDoLink(clinica)).find((s) => s._id === String(body.servicoId))
        if (!servico) throw new AppError('Escolha o serviço', 400)

        const p = body.paciente ?? {}
        const nome = String(p.nome ?? '').trim().replace(/\s+/g, ' ')
        const telefone = soNumeros(p.telefone)
        const email = String(p.email ?? '').trim().toLowerCase()
        const cpf = soNumeros(p.cpf)
        const nascimento = String(p.dataNascimento ?? '')
        if (nome.length < 3 || !nome.includes(' ')) throw new AppError('Informe o seu nome completo', 400)
        if (telefone.length < 10 || telefone.length > 11) throw new AppError('Informe o seu WhatsApp com DDD', 400)
        if (!emailValido(email)) throw new AppError('Informe um e-mail válido', 400)
        if (!cpfValido(cpf)) throw new AppError('Informe um CPF válido', 400)
        if (!DATA.test(nascimento) || nascimento < '1900-01-01' || nascimento > hojeEmBrasilia()) {
            throw new AppError('Informe a sua data de nascimento', 400)
        }

        const forma = body.forma === 'cartao' ? 'cartao' : 'pix'
        if (forma === 'cartao' && !body.cartao?.token) throw new AppError('Preencha os dados do cartão', 400)

        // O horário precisa estar livre agora (com o profissional escolhido, ou com algum deles).
        const livres = await horariosLivres(clinica, body.data, body.profissionalId || null)
        const slot = livres.find((s) => s.horaInicio === body.horaInicio)
        if (!slot) throw new AppError('Esse horário acabou de ser preenchido. Escolha outro, por favor.', 409)

        const reserva = await ReservaModel.create({
            tenantId: clinica.tenantId,
            codigo: crypto.randomBytes(18).toString('base64url'),
            paciente: { nome, telefone: mascararTelefone(telefone), email, cpf: mascararCpf(cpf), dataNascimento: diaPuro(nascimento), aceitaWhatsapp: p.aceitaWhatsapp === true },
            servicoId: servico._id,
            profissionalId: slot.profissionalIds[0],
            salaId: slot.salaId,
            data: diaPuro(body.data),
            horaInicio: slot.horaInicio,
            horaFim: slot.horaFim,
            forma,
            valor: servico.preco,
            expiraEm: new Date(Date.now() + MINUTOS_PARA_PAGAR * 60 * 1000),
        })

        // API de Orders do Mercado Pago. Valores vão como texto "150.00".
        const valorTexto = servico.preco.toFixed(2)
        const corpo = {
            type: 'online',
            processing_mode: 'automatic',
            total_amount: valorTexto,
            external_reference: reserva._id.toString(),
            description: `${clinica.nome}: ${servico.nome}`.slice(0, 250),
        }
        if (forma === 'pix') {
            Object.assign(corpo, {
                payer: { email, first_name: nome.split(' ')[0], identification: { type: 'CPF', number: cpf } },
                transactions: {
                    payments: [{ amount: valorTexto, payment_method: { id: 'pix', type: 'bank_transfer' }, expiration_time: `PT${MINUTOS_PARA_PAGAR}M` }],
                },
            })
        } else {
            const c = body.cartao
            Object.assign(corpo, {
                payer: {
                    email: String(c.payer?.email ?? email).trim().toLowerCase(),
                    identification: { type: String(c.payer?.identification?.type ?? 'CPF'), number: soNumeros(c.payer?.identification?.number) || cpf },
                },
                transactions: {
                    payments: [{
                        amount: valorTexto,
                        payment_method: {
                            id: String(c.payment_method_id ?? ''),
                            type: 'credit_card',
                            token: String(c.token),
                            installments: Math.max(1, Math.min(12, Number(c.installments) || 1)),
                        },
                    }],
                },
            })
        }

        let order
        try {
            order = await chamarMercadoPago(clinica.accessToken, 'POST', '/v1/orders', { corpo, idempotencyKey: reserva._id.toString() })
        } catch (error) {
            // 402: a order existe, mas o pagamento falhou (cartão recusado): segue com a order para mostrar o motivo.
            if (error.status === 402 && error.dados?.id) {
                order = error.dados
            } else {
                console.error('[LINK] Erro do Mercado Pago ao criar a order:', error.message)
                reserva.status = 'RECUSADA'
                reserva.mercadoPago.statusDetail = 'erro_ao_criar'
                await reserva.save()
                throw erroDoMercadoPago(error, forma === 'pix' ? 'gerar o Pix' : 'processar o cartão')
            }
        }

        const pagamento = pagamentoDaOrder(order)
        reserva.mercadoPago.pedidoId = String(order.id)
        reserva.mercadoPago.parcelas = pagamento.payment_method?.installments ?? null
        if (forma === 'pix') {
            reserva.mercadoPago.qrCode = pagamento.payment_method?.qr_code ?? null
            reserva.mercadoPago.qrCodeBase64 = pagamento.payment_method?.qr_code_base64 ?? null
            if (!reserva.mercadoPago.qrCode) {
                await chamarMercadoPago(clinica.accessToken, 'POST', `/v1/orders/${order.id}/cancel`, { idempotencyKey: `cancelar-${reserva._id}` }).catch(() => null)
                reserva.status = 'RECUSADA'
                await reserva.save()
                throw new AppError('Não foi possível gerar o Pix agora. Tente de novo ou pague no cartão.', 502)
            }
        }
        await reserva.save()
        await aplicarSituacao(reserva, order)
        return await reservaParaTela(reserva)
    },

    async consultar(codigo) {
        const reserva = await ReservaModel.findOne({ codigo: String(codigo ?? '') })
        if (!reserva) throw new AppError('Agendamento não encontrado', 404)
        if (reserva.status === 'AGUARDANDO_PAGAMENTO') await sincronizar(reserva)
        return await reservaParaTela(reserva)
    },
}

// O que a página do paciente mostra (sem CPF, e-mail ou dados da clínica além do nome).
async function reservaParaTela(reserva) {
    const [dono, servico, profissional] = await Promise.all([
        UserModel.findById(reserva.tenantId, 'nomeEmpresa telefone').lean(),
        ServicoModel.findById(reserva.servicoId, 'nome').lean(),
        ProfissionalModel.findById(reserva.profissionalId, 'nome').lean(),
    ])
    const config = await ConfiguracaoModel.findOne({ tenantId: reserva.tenantId }, 'link.slug').lean()
    return {
        codigo: reserva.codigo,
        status: reserva.status,
        clinica: { nome: dono?.nomeEmpresa ?? '', telefone: dono?.telefone ?? '', slug: config?.link?.slug ?? null },
        paciente: { nome: reserva.paciente.nome },
        servico: servico?.nome ?? '',
        profissional: profissional?.nome ?? '',
        data: reserva.data.toISOString().slice(0, 10),
        horaInicio: reserva.horaInicio,
        horaFim: reserva.horaFim,
        forma: reserva.forma,
        valor: reserva.valor,
        expiraEm: reserva.expiraEm,
        pix: reserva.forma === 'pix' && reserva.status === 'AGUARDANDO_PAGAMENTO'
            ? { qrCode: reserva.mercadoPago.qrCode, qrCodeBase64: reserva.mercadoPago.qrCodeBase64 }
            : null,
        motivoRecusa: reserva.status === 'RECUSADA' ? reserva.mercadoPago.statusDetail : null,
        parcelas: reserva.mercadoPago.parcelas,
    }
}

// ====== Situação do pagamento ======

// Atualiza a reserva pela order do Mercado Pago. Aprovada (processed/accredited): cria o agendamento (uma vez só).
async function aplicarSituacao(reserva, order) {
    const pagamento = pagamentoDaOrder(order)
    reserva.mercadoPago.status = order.status ?? null
    reserva.mercadoPago.statusDetail = pagamento.status_detail ?? order.status_detail ?? null

    if (order.status === 'processed' && order.status_detail === 'accredited') {
        const pago = Number(order.total_paid_amount ?? pagamento.paid_amount ?? 0)
        await reserva.save()
        if (pago + 0.01 < reserva.valor) {
            console.error('[LINK] Valor pago menor que o da reserva', reserva._id.toString(), pago)
            return reserva
        }
        return await confirmar(reserva)
    }
    if (['failed', 'canceled', 'expired', 'refunded', 'charged_back'].includes(order.status) && reserva.status === 'AGUARDANDO_PAGAMENTO') {
        reserva.status = order.status === 'expired' || order.status_detail === 'expired' ? 'EXPIRADA' : 'RECUSADA'
    }
    await reserva.save()
    return reserva
}

// Pergunta ao Mercado Pago (o id vem do banco, nunca do paciente).
async function sincronizar(reserva) {
    if (!reserva.mercadoPago.pedidoId || reserva.agendaId) return reserva
    const config = await ConfiguracaoModel.findOne({ tenantId: reserva.tenantId }, 'link.mercadoPago.accessToken').lean()
    const token = decifrar(config?.link?.mercadoPago?.accessToken)
    if (token) {
        try {
            const order = await chamarMercadoPago(token, 'GET', `/v1/orders/${reserva.mercadoPago.pedidoId}`)
            await aplicarSituacao(reserva, order)
        } catch (error) {
            console.error('[LINK] Erro ao consultar a order:', error.message)
        }
    }
    if (reserva.status === 'AGUARDANDO_PAGAMENTO' && reserva.expiraEm < new Date(Date.now() - 5 * 60 * 1000)) {
        reserva.status = 'EXPIRADA'
        await reserva.save()
    }
    return reserva
}

// Acha o paciente pelo CPF (único na clínica) e cadastra se for novo; depois cria o agendamento já pago.
// A trava `confirmandoEm` evita fazer duas vezes.
async function confirmar(reserva) {
    const travada = await ReservaModel.findOneAndUpdate(
        { _id: reserva._id, agendaId: null, confirmandoEm: null },
        { $set: { confirmandoEm: new Date() } },
        { new: true },
    )
    if (!travada) return await ReservaModel.findById(reserva._id)

    try {
        const { tenantId } = travada
        const digitos = soNumeros(travada.paciente.cpf)
        const porCpf = new RegExp(`^${digitos.split('').join('\\D*')}$`)
        let paciente = await PacienteModel.findOne({ tenantId, cpf: porCpf })
        if (!paciente) {
            paciente = await PacienteModel.create({
                tenantId,
                nome: travada.paciente.nome,
                telefone: travada.paciente.telefone,
                email: travada.paciente.email,
                cpf: travada.paciente.cpf,
                dataNascimento: travada.paciente.dataNascimento,
                aceitaWhatsapp: travada.paciente.aceitaWhatsapp,
            })
        }

        const agenda = await AgendaModel.create({
            tenantId,
            data: travada.data,
            horaInicio: travada.horaInicio,
            horaFim: travada.horaFim,
            salaId: travada.salaId,
            pacienteId: paciente._id,
            profissionalId: travada.profissionalId,
            servicoId: travada.servicoId,
            convenioId: null,
            agendadoPeloLink: true,
            financeiro: {
                valor: travada.valor,
                vencimento: travada.data,
                parcelamento: travada.mercadoPago.parcelas ?? 1,
                formasPagamento: [{ tipo: travada.forma === 'pix' ? 'pix' : 'cartao_credito', valor: travada.valor }],
                pagoEm: new Date(),
                recebidoPor: null,
            },
        })
        await AcompanhamentoService.registrarConsulta(tenantId, paciente._id, travada.profissionalId, travada.data)

        travada.status = 'PAGA'
        travada.agendaId = agenda._id
        await travada.save()
        return travada
    } catch (error) {
        console.error('[LINK] Pagamento aprovado mas o agendamento não foi criado:', travada._id.toString(), error)
        await ReservaModel.updateOne({ _id: travada._id }, { $set: { confirmandoEm: null } })
        throw new AppError('Seu pagamento foi aprovado, mas o agendamento ainda está sendo registrado. Atualize a página em instantes.', 500)
    }
}

// Rotina do servidor (só em produção): confere as reservas esperando pagamento, para o Pix pago com a página
// fechada também virar agendamento.
export async function conferirReservasPendentes() {
    const pendentes = await ReservaModel.find({
        status: 'AGUARDANDO_PAGAMENTO',
        'mercadoPago.pedidoId': { $ne: null },
        createdAt: { $gt: new Date(Date.now() - 3 * 60 * 60 * 1000) },
    }).limit(100)
    for (const reserva of pendentes) {
        await sincronizar(reserva).catch((error) => console.error('[LINK] Falha ao conferir reserva:', error.message))
    }
}
