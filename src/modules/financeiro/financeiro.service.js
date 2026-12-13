import mongoose from 'mongoose'
import AgendaModel from '../agenda/agenda.model.js'
import CobrancaModel from '../cobranca/cobranca.model.js'
import ConvenioModel, { pagaOPlano } from '../convenio/convenio.model.js'
import ComissaoPagamentoModel from '../comissao/comissao-pagamento.model.js'
import LancamentoModel from './lancamento.model.js'
import PacoteModel from '../pacote/pacote.model.js'
import {
    PERIODOS, hojeDiaPuro, inicioDoPeriodoDiaPuro, fimDoPeriodoDiaPuro, diaPuroDe, instanteDeBrasilia,
} from '../shared/utils/dia-puro.js'

// Financeiro da clínica (só a dona): faturamento, recebimentos, despesas, repasses, lucro e o extrato do período.
//  - Faturamento (competência): atendimentos realizados no período (pela data da consulta) + receitas avulsas do período.
//  - Recebido (caixa): pagamentos registrados no período (atendimento, parcela do pacote ou receita avulsa).
//  - Lucro = faturamento − repasses dos atendimentos do período − despesas do período.

// Formas de pagamento registradas no agendamento (as mesmas da tela de agendar).
export const FORMAS_PAGAMENTO = ['pix', 'dinheiro', 'cartao_credito', 'cartao_debito']

// O extrato de um ano inteiro pode ser grande: acima disso, a tela avisa para escolher um período menor.
const LIMITE_EXTRATO = 3000

const oid = (id) => new mongoose.Types.ObjectId(String(id))

function arredondar(valor) {
    return Math.round((valor ?? 0) * 100) / 100
}

function horaDeBrasilia(instante) {
    return new Date(instante).toLocaleTimeString('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })
}

// Período pedido na tela: diario, semanal, mensal ou anual, contendo o dia `data` (padrão: hoje).
export function periodoDaConsulta(query = {}) {
    const chave = PERIODOS.includes(query.periodo) ? query.periodo : 'mensal'
    const referencia = diaPuroDe(query.data) ?? hojeDiaPuro()
    const inicio = inicioDoPeriodoDiaPuro(chave, referencia)
    const fim = fimDoPeriodoDiaPuro(chave, inicio)
    return { chave, inicio, fim }
}

// O período imediatamente anterior, para comparar (mês passado, ano passado...).
function periodoAnterior({ chave, inicio }) {
    const referencia = new Date(inicio.getTime() - 24 * 60 * 60 * 1000)
    const inicioAnterior = inicioDoPeriodoDiaPuro(chave, referencia)
    return { chave, inicio: inicioAnterior, fim: inicio }
}

// Quanto do valor do atendimento entrou em cada forma. Nas sessões de um pacote as formas guardam o total do pacote:
// cada sessão fica com a sua parte, na mesma proporção entre as formas.
function formasDoAtendimento(agenda) {
    const formas = agenda.financeiro?.formasPagamento ?? []
    const soma = formas.reduce((s, f) => s + (Number(f.valor) || 0), 0)
    const valor = agenda.financeiro?.valor ?? 0
    if (!soma || !valor) return []
    return formas.map((f) => ({ tipo: f.tipo, valor: arredondar(valor * ((Number(f.valor) || 0) / soma)) }))
}

// Situação do pagamento de um atendimento realizado.
//  pago | a_receber | convenio (o plano paga à clínica) | gratuito | pacote (cobrança à vista ou parcelada à parte)
//  | pacote_sessao (sessão de um pacote do paciente, pago na venda)
function situacaoDoAtendimento(agenda, planoPaga, cobranca) {
    const valor = agenda.financeiro?.valor ?? 0
    // Sessão de um pacote já pago na venda: vale a parte dela no pacote.
    if (agenda.pacoteId) return { situacao: 'pacote_sessao', pacote: agenda.pacoteId?.nome ?? null }
    if (cobranca) {
        const pagas = cobranca.parcelas.filter((p) => p.pagoEm).length
        return { situacao: 'pacote', parcelas: { pagas, total: cobranca.parcelas.length } }
    }
    if (planoPaga) {
        const copart = agenda.financeiro?.coparticipacao ?? 0
        return { situacao: 'convenio', coparticipacao: copart, coparticipacaoPaga: copart > 0 && !!agenda.financeiro?.pagoEm }
    }
    if (!valor) return { situacao: 'gratuito' }
    return { situacao: agenda.financeiro?.pagoEm ? 'pago' : 'a_receber' }
}

// Faturamento, repasses e despesas de um período, só em números (para comparar com o período anterior).
async function numerosDoPeriodo(tenantId, { inicio, fim }) {
    const [[atendimentos], [manuais]] = await Promise.all([
        AgendaModel.aggregate([
            { $match: { tenantId, status: 'realizado', data: { $gte: inicio, $lt: fim } } },
            { $group: { _id: null, faturamento: { $sum: { $ifNull: ['$financeiro.valor', 0] } }, repasse: { $sum: { $ifNull: ['$comissao.valor', 0] } } } },
        ]),
        LancamentoModel.aggregate([
            { $match: { tenantId, data: { $gte: inicio, $lt: fim } } },
            {
                $group: {
                    _id: null,
                    despesas: { $sum: { $cond: [{ $eq: ['$tipo', 'despesa'] }, '$valor', 0] } },
                    receitas: { $sum: { $cond: [{ $eq: ['$tipo', 'receita'] }, '$valor', 0] } },
                },
            },
        ]),
    ])
    const faturamento = arredondar((atendimentos?.faturamento ?? 0) + (manuais?.receitas ?? 0))
    const repasse = arredondar(atendimentos?.repasse)
    const despesa = arredondar(manuais?.despesas)
    return { faturamento, lucro: arredondar(faturamento - repasse - despesa) }
}

// Recebimentos registrados no período (caixa): atendimentos avulsos, parcelas de cobranças antigas, receitas avulsas
// e pacotes vendidos, menos o que foi devolvido ao encerrar pacotes.
async function recebidoNoPeriodo(tenantId, { inicio, fim }) {
    const desde = instanteDeBrasilia(inicio)
    const ate = instanteDeBrasilia(fim)
    const [[atendimentos], [parcelas], [receitas], [pacotes], [devolucoes]] = await Promise.all([
        AgendaModel.aggregate([
            // O que o paciente pagou ao profissional não entrou no caixa da clínica: é acertado no repasse.
            // Sessão de pacote não entra: o dinheiro entrou na venda do pacote (somada abaixo).
            { $match: { tenantId, cobrancaId: null, pacoteId: null, 'financeiro.comProfissional': { $ne: true }, 'financeiro.pagoEm': { $gte: desde, $lt: ate } } },
            {
                $group: {
                    _id: null,
                    // Pelo convênio, o paciente paga só a coparticipação.
                    total: { $sum: { $cond: [{ $gt: ['$financeiro.coparticipacao', 0] }, '$financeiro.coparticipacao', { $ifNull: ['$financeiro.valor', 0] }] } },
                    quantidade: { $sum: 1 },
                },
            },
        ]),
        CobrancaModel.aggregate([
            { $match: { tenantId, 'parcelas.pagoEm': { $gte: desde, $lt: ate } } },
            { $unwind: '$parcelas' },
            { $match: { 'parcelas.pagoEm': { $gte: desde, $lt: ate } } },
            { $group: { _id: null, total: { $sum: '$parcelas.valor' }, quantidade: { $sum: 1 } } },
        ]),
        LancamentoModel.aggregate([
            { $match: { tenantId, tipo: 'receita', pagoEm: { $gte: desde, $lt: ate } } },
            { $group: { _id: null, total: { $sum: '$valor' }, quantidade: { $sum: 1 } } },
        ]),
        // Pacotes vendidos (pagos no ato) e o que foi devolvido ao paciente ao encerrar um pacote.
        PacoteModel.aggregate([
            { $match: { tenantId, pagoEm: { $gte: desde, $lt: ate } } },
            { $group: { _id: null, total: { $sum: '$valor' }, quantidade: { $sum: 1 } } },
        ]),
        PacoteModel.aggregate([
            { $match: { tenantId, devolvido: { $gt: 0 }, encerradoEm: { $gte: desde, $lt: ate } } },
            { $group: { _id: null, total: { $sum: '$devolvido' } } },
        ]),
    ])
    return {
        total: arredondar((atendimentos?.total ?? 0) + (parcelas?.total ?? 0) + (receitas?.total ?? 0) + (pacotes?.total ?? 0) - (devolucoes?.total ?? 0)),
        quantidade: (atendimentos?.quantidade ?? 0) + (parcelas?.quantidade ?? 0) + (receitas?.quantidade ?? 0) + (pacotes?.quantidade ?? 0),
    }
}

export const FinanceiroService = {

    async painel(tenantIdBruto, query) {
        const tenantId = oid(tenantIdBruto)
        const periodo = periodoDaConsulta(query)
        const { inicio, fim } = periodo
        const hoje = hojeDiaPuro()

        const [agendas, convenios, lancamentos, repassesPagos, recebido, anterior] = await Promise.all([
            AgendaModel.find({ tenantId, status: 'realizado', data: { $gte: inicio, $lt: fim } })
                .select('data horaInicio horaFim pacienteId profissionalId servicoId convenioId financeiro comissao cobrancaId pacoteId importado')
                .populate('pacoteId', 'nome')
                .populate('pacienteId', 'nome')
                .populate('profissionalId', 'nome')
                .populate('servicoId', 'nome')
                .populate('financeiro.recebidoPor', 'nomeCompleto role')
                .sort({ data: -1, horaInicio: -1 })
                .lean(),
            ConvenioModel.find({ tenantId }, 'nome quemPaga').lean(),
            LancamentoModel.find({ tenantId, data: { $gte: inicio, $lt: fim } })
                .populate('criadoPor', 'nomeCompleto')
                .populate('pagoPor', 'nomeCompleto')
                .sort({ data: -1, createdAt: -1 })
                .lean(),
            ComissaoPagamentoModel.find({ tenantId, createdAt: { $gte: instanteDeBrasilia(inicio), $lt: instanteDeBrasilia(fim) } })
                .populate('profissionalId', 'nome')
                .populate('pagoPor', 'nomeCompleto')
                .sort({ createdAt: -1 })
                .lean(),
            recebidoNoPeriodo(tenantId, periodo),
            numerosDoPeriodo(tenantId, periodoAnterior(periodo)),
        ])
        const [pacotesVendidos, pacotesDevolvidos] = await Promise.all([
            PacoteModel.find({ tenantId, pagoEm: { $gte: instanteDeBrasilia(inicio), $lt: instanteDeBrasilia(fim) } })
                .populate('pacienteId', 'nome')
                .populate('recebidoPor', 'nomeCompleto role')
                .lean(),
            PacoteModel.find({ tenantId, devolvido: { $gt: 0 }, encerradoEm: { $gte: instanteDeBrasilia(inicio), $lt: instanteDeBrasilia(fim) } })
                .populate('pacienteId', 'nome')
                .populate('encerradoPor', 'nomeCompleto')
                .lean(),
        ])

        const convenioPorId = new Map(convenios.map((c) => [String(c._id), c]))
        const idsCobranca = [...new Set(agendas.filter((a) => a.cobrancaId).map((a) => String(a.cobrancaId)))]
        const cobrancas = idsCobranca.length
            ? await CobrancaModel.find({ _id: { $in: idsCobranca }, tenantId }, 'modo parcelas').lean()
            : []
        const cobrancaPorId = new Map(cobrancas.map((c) => [String(c._id), c]))

        // Atendimentos: totais, formas de pagamento e o que falta receber
        const formas = Object.fromEntries(FORMAS_PAGAMENTO.map((f) => [f, 0]))
        Object.assign(formas, { outras: 0, convenio: 0, pacote: 0, semForma: 0 })
        const aReceber = { total: 0, quantidade: 0 }
        let faturamento = 0
        let repasse = 0
        let repasseJaPago = 0
        // Controle por profissional: atendeu, quanto foi pago na recepção, quanto ficou sem pagamento registrado e
        // quanto o paciente pagou direto a ele (o que ajuda a dona a ver para onde o dinheiro está indo).
        const porProfissional = new Map()

        const entradas = agendas.map((agenda) => {
            const valor = agenda.financeiro?.valor ?? 0
            const convenio = agenda.convenioId ? convenioPorId.get(String(agenda.convenioId)) : null
            const planoPaga = pagaOPlano(convenio)
            const cobranca = agenda.cobrancaId ? cobrancaPorId.get(String(agenda.cobrancaId)) : null
            const formasAtendimento = formasDoAtendimento(agenda)
            const situacao = situacaoDoAtendimento(agenda, planoPaga, cobranca)

            faturamento += valor
            repasse += agenda.comissao?.valor ?? 0
            if (agenda.comissao?.pagamentoId) repasseJaPago += agenda.comissao?.valor ?? 0

            if (formasAtendimento.length) {
                for (const f of formasAtendimento) {
                    if (f.tipo in formas && FORMAS_PAGAMENTO.includes(f.tipo)) formas[f.tipo] += f.valor
                    else formas.outras += f.valor
                }
            } else if (planoPaga) formas.convenio += valor
            else if (cobranca || agenda.pacoteId) formas.pacote += valor
            else formas.semForma += valor

            if (situacao.situacao === 'a_receber') {
                aReceber.total += valor
                aReceber.quantidade += 1
            }

            const idProf = String(agenda.profissionalId?._id ?? agenda.profissionalId ?? '')
            if (idProf && !agenda.importado) {
                const linha = porProfissional.get(idProf) ?? { profissional: { _id: idProf, nome: agenda.profissionalId?.nome ?? null }, atendimentos: 0, faturado: 0, semPagamento: { total: 0, quantidade: 0 }, comProfissional: { total: 0, quantidade: 0 } }
                linha.atendimentos += 1
                linha.faturado += valor
                if (situacao.situacao === 'a_receber') {
                    linha.semPagamento.total += valor
                    linha.semPagamento.quantidade += 1
                }
                if (agenda.financeiro?.comProfissional) {
                    const copart = agenda.financeiro.coparticipacao ?? 0
                    linha.comProfissional.total += copart > 0 ? copart : valor
                    linha.comProfissional.quantidade += 1
                }
                porProfissional.set(idProf, linha)
            }

            const recebidoPor = agenda.financeiro?.recebidoPor
            return {
                _id: agenda._id,
                tipo: 'entrada',
                origem: 'atendimento',
                data: agenda.data,
                hora: agenda.horaInicio,
                paciente: agenda.pacienteId?.nome ?? null,
                servico: agenda.servicoId?.nome ?? null,
                profissional: agenda.profissionalId?.nome ?? null,
                convenio: convenio?.nome ?? null,
                valor: arredondar(valor),
                formas: formasAtendimento,
                ...situacao,
                pagoEm: agenda.financeiro?.pagoEm ?? null,
                recebidoPor: recebidoPor ? { nome: recebidoPor.nomeCompleto, papel: recebidoPor.role } : null,
                comProfissional: !!agenda.financeiro?.comProfissional,
                repasse: arredondar(agenda.comissao?.valor),
                importado: !!agenda.importado,
            }
        })

        // Lançamentos manuais do período: despesas e receitas avulsas
        const despesasPorCategoria = new Map()
        const totaisDespesa = { total: 0, pagas: 0, aPagar: 0, vencidas: 0, quantidade: 0 }
        const totaisReceita = { total: 0, recebidas: 0, quantidade: 0 }
        const linhasLancamento = lancamentos.map((l) => {
            const pago = !!l.pagoEm
            if (l.tipo === 'despesa') {
                totaisDespesa.total += l.valor
                totaisDespesa.quantidade += 1
                if (pago) totaisDespesa.pagas += l.valor
                else {
                    totaisDespesa.aPagar += l.valor
                    if (l.data < hoje) totaisDespesa.vencidas += 1
                }
                despesasPorCategoria.set(l.categoria, (despesasPorCategoria.get(l.categoria) ?? 0) + l.valor)
            } else {
                totaisReceita.total += l.valor
                totaisReceita.quantidade += 1
                faturamento += l.valor
                if (pago) totaisReceita.recebidas += l.valor
                else {
                    aReceber.total += l.valor
                    aReceber.quantidade += 1
                }
                if (FORMAS_PAGAMENTO.includes(l.formaPagamento)) formas[l.formaPagamento] += l.valor
                else if (l.formaPagamento) formas.outras += l.valor
                else formas.semForma += l.valor
            }
            const pendente = l.tipo === 'despesa' ? 'a_pagar' : 'a_receber'
            return {
                _id: l._id,
                tipo: l.tipo === 'despesa' ? 'saida' : 'entrada',
                origem: l.tipo,
                data: l.data,
                hora: null,
                descricao: l.descricao,
                categoria: l.categoria,
                fornecedor: l.fornecedor || null,
                observacao: l.observacao || null,
                valor: arredondar(l.valor),
                formaPagamento: l.formaPagamento ?? null,
                situacao: pago ? 'pago' : (l.data < hoje ? 'vencida' : pendente),
                pagoEm: l.pagoEm ?? null,
                pagoPor: l.pagoPor?.nomeCompleto ?? null,
                lancadoPor: l.criadoPor?.nomeCompleto ?? null,
                recorrente: !!l.grupoRecorrenciaId,
            }
        })

        // Repasses pagos no período (saem do caixa no dia do pagamento)
        const saidasRepasse = repassesPagos.map((p) => ({
            _id: p._id,
            tipo: p.valor < 0 ? 'entrada' : 'saida',
            origem: 'repasse',
            data: hojeDiaPuro(p.createdAt),
            hora: horaDeBrasilia(p.createdAt),
            profissional: p.profissionalId?.nome ?? null,
            quantidade: p.quantidade,
            descontado: arredondar(p.descontado),
            // Acerto negativo: o profissional devolveu à clínica o que recebeu dos pacientes (entra no caixa).
            valor: arredondar(Math.abs(p.valor)),
            devolucao: p.valor < 0,
            situacao: 'pago',
            pagoEm: p.createdAt,
            pagoPor: p.pagoPor?.nomeCompleto ?? null,
        }))

        // Pacotes: a venda entra no caixa no dia em que foi paga; a devolução sai no dia em que o pacote foi encerrado.
        const linhasPacote = [
            ...pacotesVendidos.map((p) => ({
                _id: p._id,
                tipo: 'entrada',
                origem: 'pacote',
                data: hojeDiaPuro(p.pagoEm),
                hora: horaDeBrasilia(p.pagoEm),
                paciente: p.pacienteId?.nome ?? null,
                servico: p.nome,
                atendimentos: p.atendimentos,
                valor: arredondar(p.valor),
                formaPagamento: p.formaPagamento,
                situacao: 'pago',
                pagoEm: p.pagoEm,
                recebidoPor: p.recebidoPor ? { nome: p.recebidoPor.nomeCompleto, papel: p.recebidoPor.role } : null,
            })),
            ...pacotesDevolvidos.map((p) => ({
                _id: `${p._id}-devolucao`,
                tipo: 'saida',
                origem: 'devolucao_pacote',
                data: hojeDiaPuro(p.encerradoEm),
                hora: horaDeBrasilia(p.encerradoEm),
                paciente: p.pacienteId?.nome ?? null,
                servico: p.nome,
                valor: arredondar(p.devolvido),
                situacao: 'pago',
                pagoEm: p.encerradoEm,
                pagoPor: p.encerradoPor?.nomeCompleto ?? null,
            })),
        ]

        const extrato = [...entradas, ...linhasLancamento, ...saidasRepasse, ...linhasPacote].sort((a, b) =>
            new Date(b.data) - new Date(a.data) || String(b.hora ?? '').localeCompare(String(a.hora ?? '')))

        const lucro = faturamento - repasse - totaisDespesa.total
        const atendimentos = agendas.length
        const faturamentoAtendimentos = faturamento - totaisReceita.total

        return {
            periodo: { chave: periodo.chave, inicio, fim: new Date(fim.getTime() - 24 * 60 * 60 * 1000) },
            resumo: {
                atendimentos,
                faturamento: arredondar(faturamento),
                ticketMedio: atendimentos ? arredondar(faturamentoAtendimentos / atendimentos) : 0,
                faturamentoAtendimentos: arredondar(faturamentoAtendimentos),
                receitasAvulsas: { total: arredondar(totaisReceita.total), recebidas: arredondar(totaisReceita.recebidas), quantidade: totaisReceita.quantidade },
                recebido,
                aReceber: { total: arredondar(aReceber.total), quantidade: aReceber.quantidade },
                repasse: { total: arredondar(repasse), pago: arredondar(repasseJaPago), pendente: arredondar(repasse - repasseJaPago) },
                repassesPagosNoPeriodo: arredondar(repassesPagos.reduce((s, p) => s + p.valor, 0)),
                despesas: {
                    total: arredondar(totaisDespesa.total),
                    pagas: arredondar(totaisDespesa.pagas),
                    aPagar: arredondar(totaisDespesa.aPagar),
                    vencidas: totaisDespesa.vencidas,
                    quantidade: totaisDespesa.quantidade,
                },
                lucro: arredondar(lucro),
                margem: faturamento > 0 ? Math.round((lucro / faturamento) * 1000) / 10 : null,
                anterior,
            },
            formasPagamento: Object.fromEntries(Object.entries(formas).map(([k, v]) => [k, arredondar(v)])),
            despesasPorCategoria: [...despesasPorCategoria]
                .map(([categoria, total]) => ({ categoria, total: arredondar(total) }))
                .sort((a, b) => b.total - a.total),
            extrato: extrato.slice(0, LIMITE_EXTRATO),
            extratoCortado: extrato.length > LIMITE_EXTRATO,
            porProfissional: [...porProfissional.values()]
                .map((l) => ({
                    ...l,
                    faturado: arredondar(l.faturado),
                    semPagamento: { ...l.semPagamento, total: arredondar(l.semPagamento.total) },
                    comProfissional: { ...l.comProfissional, total: arredondar(l.comProfissional.total) },
                }))
                .sort((a, b) => b.semPagamento.total + b.comProfissional.total - (a.semPagamento.total + a.comProfissional.total) || b.atendimentos - a.atendimentos),
        }
    },
}
