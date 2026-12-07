import mongoose from 'mongoose'

export const STATUS_RESERVA = ['AGUARDANDO_PAGAMENTO', 'PAGA', 'RECUSADA', 'EXPIRADA']

// Reserva feita pelo paciente no link de agendamento. Enquanto o pagamento não é aprovado, ela segura o horário do
// profissional e a sala até `expiraEm`; aprovada, vira um agendamento normal (já pago) e o paciente é cadastrado.
const reservaSchema = new mongoose.Schema({
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'users', required: true, index: true },
    // código público (vai no link "meu agendamento"); difícil de adivinhar
    codigo: { type: String, required: true, unique: true },
    status: { type: String, enum: STATUS_RESERVA, default: 'AGUARDANDO_PAGAMENTO' },
    paciente: {
        nome: { type: String, required: true, trim: true },
        telefone: { type: String, required: true },
        email: { type: String, required: true },
        cpf: { type: String, required: true },
        dataNascimento: { type: Date, required: true },
        aceitaWhatsapp: { type: Boolean, default: false },
    },
    servicoId: { type: mongoose.Schema.Types.ObjectId, ref: 'servicos', required: true },
    profissionalId: { type: mongoose.Schema.Types.ObjectId, ref: 'profissionais', required: true },
    salaId: { type: mongoose.Schema.Types.ObjectId, ref: 'salas', required: true },
    // dia puro (meia-noite UTC) + horas de Brasília, como na agenda
    data: { type: Date, required: true },
    horaInicio: { type: String, required: true },
    horaFim: { type: String, required: true },
    forma: { type: String, enum: ['pix', 'cartao'], required: true },
    valor: { type: Number, required: true },
    mercadoPago: {
        pedidoId: { type: String, default: null },
        status: { type: String, default: null },
        statusDetail: { type: String, default: null },
        parcelas: { type: Number, default: null },
        qrCode: { type: String, default: null },
        qrCodeBase64: { type: String, default: null },
    },
    expiraEm: { type: Date, required: true },
    // pagamento aprovado: o agendamento criado
    agendaId: { type: mongoose.Schema.Types.ObjectId, ref: 'agendas', default: null },
    // trava para não criar o agendamento duas vezes (a página e a rotina conferindo juntas)
    confirmandoEm: { type: Date, default: null },
}, { timestamps: true, collection: 'reservas_online' })

reservaSchema.index({ tenantId: 1, status: 1, data: 1 })

const ReservaModel = mongoose.models.reservas_online || mongoose.model('reservas_online', reservaSchema)

export default ReservaModel
