import ConfiguracaoModel from './configuracao.model.js'
import AppError from '../../errors/AppError.js'

// Sem nada salvo: segunda a sexta das 8h às 18h, sábado até o meio-dia, domingo fechado.
const PADRAO_SEMANA = [
    { aberto: false, inicio: '08:00', fim: '18:00' },
    ...Array.from({ length: 5 }, () => ({ aberto: true, inicio: '08:00', fim: '18:00' })),
    { aberto: true, inicio: '08:00', fim: '12:00' },
]
const HORA = /^([01]\d|2[0-3]):(00|30)$/
const DATA = /^\d{4}-\d{2}-\d{2}$/
const MAX_EXCECOES = 300
const NOMES_DIAS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado']

const hojeEmBrasilia = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' })
const dataBR = (iso) => iso.split('-').reverse().join('/')

// 0 = domingo ... 6 = sábado de um "2026-12-24"
export function diaDaSemanaDe(dataISO) {
    const [ano, mes, dia] = dataISO.split('-').map(Number)
    return new Date(Date.UTC(ano, mes - 1, dia)).getUTCDay()
}

function limparHorario(h, padrao) {
    return {
        aberto: h?.aberto !== false,
        inicio: HORA.test(h?.inicio ?? '') ? h.inicio : padrao.inicio,
        fim: HORA.test(h?.fim ?? '') ? h.fim : padrao.fim,
    }
}

function validarHorario(h, onde) {
    if (h?.aberto === false) return { ...limparHorario(h, { inicio: '08:00', fim: '18:00' }), aberto: false }
    if (!HORA.test(h?.inicio ?? '') || !HORA.test(h?.fim ?? '')) throw new AppError(`${onde}: escolha a hora de abrir e de fechar`, 400)
    if (h.inicio >= h.fim) throw new AppError(`${onde}: a hora de abrir precisa vir antes da de fechar`, 400)
    return { aberto: true, inicio: h.inicio, fim: h.fim }
}

export const ConfiguracaoService = {
    // Horário da semana e os próximos dias diferentes (os que já passaram não interessam mais).
    async horarios(tenantId) {
        const doc = await ConfiguracaoModel.findOne({ tenantId }).lean()
        const hoje = hojeEmBrasilia()
        return {
            configurado: !!doc?.semana?.length,
            semana: PADRAO_SEMANA.map((padrao, i) => limparHorario(doc?.semana?.[i] ?? padrao, padrao)),
            excecoes: (doc?.excecoes ?? [])
                .filter((e) => e.data >= hoje)
                .map((e) => ({ data: e.data, ...limparHorario(e, { inicio: '08:00', fim: '18:00' }) }))
                .sort((a, b) => a.data.localeCompare(b.data)),
        }
    },

    // A tela manda sempre a semana inteira e a lista completa de dias diferentes.
    async salvarHorarios(tenantId, { semana, excecoes } = {}) {
        if (!Array.isArray(semana) || semana.length !== 7) throw new AppError('Informe o horário dos 7 dias da semana', 400)
        if (!Array.isArray(excecoes)) throw new AppError('Lista de dias diferentes inválida', 400)
        if (excecoes.length > MAX_EXCECOES) throw new AppError('Dias diferentes demais. Apague os que não precisa mais.', 400)

        const hoje = hojeEmBrasilia()
        const vistos = new Set()
        const excecoesLimpas = []
        for (const e of excecoes) {
            if (!DATA.test(e?.data ?? '') || Number.isNaN(new Date(`${e.data}T12:00:00Z`).getTime())) {
                throw new AppError('Data inválida nos dias diferentes', 400)
            }
            if (e.data < hoje) continue
            if (vistos.has(e.data)) throw new AppError(`O dia ${dataBR(e.data)} está repetido`, 400)
            vistos.add(e.data)
            excecoesLimpas.push({ data: e.data, ...validarHorario(e, `Dia ${dataBR(e.data)}`) })
        }

        await ConfiguracaoModel.updateOne(
            { tenantId },
            {
                $set: {
                    semana: semana.map((h, i) => validarHorario(h, NOMES_DIAS[i])),
                    excecoes: excecoesLimpas.sort((a, b) => a.data.localeCompare(b.data)),
                },
            },
            { upsert: true }
        )
        return await this.horarios(tenantId)
    },
}

// Horário que vale num dia: o dia diferente, se tiver; senão o da semana.
export function horarioDoDia(config, dataISO) {
    return config.excecoes.find((e) => e.data === dataISO) ?? config.semana[diaDaSemanaDe(dataISO)]
}
