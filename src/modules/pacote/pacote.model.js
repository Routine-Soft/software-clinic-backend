import mongoose from 'mongoose'

// Pacote comprado por um paciente: um serviço com mais de um atendimento, pago de uma vez só, no ato.
// O paciente vai usando as sessões sem data de validade; cada sessão é um agendamento com `pacoteId`
// e vale `valor ÷ atendimentos` (é sobre esse valor que o profissional que atender ganha o repasse).
const pacoteSchema = new mongoose.Schema({
    pacienteId: { type: mongoose.Schema.Types.ObjectId, ref: 'pacientes', required: true },
    servicoId: { type: mongoose.Schema.Types.ObjectId, ref: 'servicos', required: true },
    // Copiados do serviço na venda: mudar o serviço depois não altera o que o paciente já comprou.
    nome: { type: String, required: true },
    atendimentos: { type: Number, required: true, min: 1 },
    valor: { type: Number, required: true, min: 0 },

    formaPagamento: { type: String, enum: ['pix', 'dinheiro', 'cartao_credito', 'cartao_debito'], required: true },
    pagoEm: { type: Date, required: true },
    // Quem registrou a venda (recepção ou administração), para o extrato do Financeiro.
    recebidoPor: { type: mongoose.Schema.Types.ObjectId, ref: 'users', default: null },

    // Encerrado pela clínica (não dá mais para agendar sessões). `devolvido`: quanto foi devolvido ao paciente
    // pelas sessões não usadas (zero = encerrou sem devolver; a clínica decide).
    encerradoEm: { type: Date, default: null },
    encerradoPor: { type: mongoose.Schema.Types.ObjectId, ref: 'users', default: null },
    devolvido: { type: Number, default: 0, min: 0 },
    observacao: { type: String, default: '' },

    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'users', required: true, index: true },
}, { timestamps: true })

pacoteSchema.index({ tenantId: 1, pacienteId: 1, createdAt: -1 })

const PacoteModel = mongoose.models.pacotes || mongoose.model('pacotes', pacoteSchema)

export default PacoteModel
