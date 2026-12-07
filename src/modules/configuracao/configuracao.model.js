import mongoose from 'mongoose'

// Ajustes da clínica que a dona e a recepção mudam sozinhas (um documento por clínica): horário de atendimento de
// cada dia da semana e os dias com horário diferente (feriado, recesso, plantão).
const horario = {
    aberto: { type: Boolean, default: true },
    inicio: { type: String, default: '08:00' }, // a clínica abre
    fim: { type: String, default: '18:00' }, // a clínica fecha (a consulta precisa terminar até aqui)
}

const configuracaoSchema = new mongoose.Schema({
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'users', required: true, unique: true },
    // 0 = domingo ... 6 = sábado
    semana: { type: [new mongoose.Schema(horario, { _id: false })], default: undefined },
    // Um dia específico com horário diferente da semana (ou fechado): "2026-12-24". Vale mais que a semana.
    excecoes: {
        type: [new mongoose.Schema({ data: { type: String, required: true }, ...horario }, { _id: false })],
        default: [],
    },

    // Link de agendamento online (página pública #/agendar/<slug>): o paciente escolhe serviço, profissional, dia e
    // hora e paga a consulta inteira no Pix ou cartão, direto na conta do Mercado Pago da clínica.
    link: {
        ativo: { type: Boolean, default: false },
        slug: { type: String, default: undefined },
        // Vazio = nenhum serviço / todos os profissionais.
        servicoIds: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'servicos' }], default: [] },
        profissionalIds: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'profissionais' }], default: [] },
        duracaoMinutos: { type: Number, default: 50 },
        // Credenciais da conta da clínica. O Access Token fica criptografado (link-agendamento/cripto.js) e nunca
        // volta para a tela: ela só vê a conta conectada e o final do token.
        mercadoPago: {
            accessToken: { type: String, default: null },
            publicKey: { type: String, default: null },
            conta: { type: String, default: null },
            final: { type: String, default: null },
        },
    },
}, { timestamps: true, collection: 'configuracoes' })

configuracaoSchema.index({ 'link.slug': 1 }, { unique: true, partialFilterExpression: { 'link.slug': { $type: 'string' } } })

const ConfiguracaoModel = mongoose.models.configuracoes || mongoose.model('configuracoes', configuracaoSchema)

export default ConfiguracaoModel
