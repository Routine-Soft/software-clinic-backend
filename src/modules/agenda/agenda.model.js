import mongoose from 'mongoose'

const formaPagamentoSchema = new mongoose.Schema({
    tipo: { type: String, required: true },
    valor: { type: Number, required: true },
}, { _id: false })

const agendaSchema = new mongoose.Schema({
    data: { type: Date, required: true },
    horaInicio: { type: String, required: true },
    horaFim: { type: String, required: true },

    salaId: { type: mongoose.Schema.Types.ObjectId, ref: 'salas', required: true },
    pacienteId: { type: mongoose.Schema.Types.ObjectId, ref: 'pacientes', required: true },
    profissionalId: { type: mongoose.Schema.Types.ObjectId, ref: 'profissionais', required: true },
    servicoId: { type: mongoose.Schema.Types.ObjectId, ref: 'servicos', required: true },
    convenioId: { type: mongoose.Schema.Types.ObjectId, ref: 'convenios', default: null },

    status: { type: String, enum: ['aguardando', 'realizado', 'faltou', 'cancelado'], default: 'aguardando' },
    realizadoEm: { type: Date, default: null },
    // Quando o profissional finalizou o atendimento. Na clínica em que a recepção confirma, isso só avisa: a consulta
    // continua "aguardando" até a recepção ou a dona confirmar.
    finalizadoEm: { type: Date, default: null },

    // Sala de espera: quando o paciente chegou (marcado pela recepção) e a última vez em que foi chamado na TV.
    chegouEm: { type: Date, default: null },
    chamadoEm: { type: Date, default: null },

    // Comissão do profissional por este atendimento, calculada no momento em que ele é marcado como realizado,
    // pela regra do serviço para o convênio do atendimento (mudar a regra depois não altera o que já foi feito).
    // percentual: preenchido quando a regra era percentual (valor = percentual do valor cobrado).
    // pagamentoId nulo = pendente; preenchido = já paga naquele pagamento.
    comissao: {
        valor: { type: Number, default: 0 },
        percentual: { type: Number, default: null },
        pagamentoId: { type: mongoose.Schema.Types.ObjectId, ref: 'comissaopagamentos', default: null },
    },

    grupoRecorrenciaId: { type: mongoose.Schema.Types.ObjectId, default: null },

    // Lembrete pelo WhatsApp da clínica, 24 horas antes (ver lembrete-whatsapp). Trocar o dia, o horário ou o
    // paciente zera o registro, para o novo horário ganhar o próprio lembrete.
    lembrete: {
        enviadoEm: { type: Date, default: null },
        mensagemId: { type: String, default: null },
        situacao: { type: String, enum: ['enviando', 'enviado', 'falhou', null], default: null },
        erro: { type: String, default: null },
    },

    financeiro: {
        valor: { type: Number, required: true },
        vencimento: { type: Date, required: true },
        parcelamento: { type: Number, default: 1 },
        formasPagamento: { type: [formaPagamentoSchema], default: [] },
        // Quando o paciente pagou este agendamento. Nas sessões à vista ou parceladas, quem manda é a cobrança.
        pagoEm: { type: Date, default: null },
        // Quem registrou o pagamento (recepção ou administração), para o extrato do Financeiro.
        recebidoPor: { type: mongoose.Schema.Types.ObjectId, ref: 'users', default: null },
        // O paciente pagou direto ao profissional (não à clínica). O dinheiro não entra no caixa da clínica e o que o
        // paciente pagou é descontado do repasse do profissional (ver comissao.service).
        comProfissional: { type: Boolean, default: false },
        // Parte do paciente no atendimento pelo plano, guardada como estava no convênio ao agendar.
        coparticipacao: { type: Number, default: 0 },
    },
    cobrancaId: { type: mongoose.Schema.Types.ObjectId, ref: 'cobrancas', default: null },

    // Sessão de um pacote comprado pelo paciente (ver módulo `pacote`): já está paga pelo pacote (`financeiro.pagoEm`
    // é o dia da venda) e vale a parte dela no pacote. Não entra de novo no caixa: o dinheiro entrou na venda.
    pacoteId: { type: mongoose.Schema.Types.ObjectId, ref: 'pacotes', default: null },
    // Falta numa sessão de pacote: a clínica decide se a sessão volta para o pacote (true) ou conta como usada.
    pacoteSessaoDevolvida: { type: Boolean, default: false },

    // Marcado pelo próprio paciente no link de agendamento online (já pago pelo Mercado Pago da clínica).
    agendadoPeloLink: { type: Boolean, default: false },

    // Veio de outro sistema pela importação de planilha. Entra sem repasse (comissão zero): o outro sistema já pagou.
    importado: { type: Boolean, default: false },

    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'users', required: true, index: true },

}, { timestamps: true });

agendaSchema.index({ tenantId: 1, profissionalId: 1, data: 1 })
agendaSchema.index({ tenantId: 1, salaId: 1, data: 1 })
agendaSchema.index({ tenantId: 1, pacoteId: 1 }, { partialFilterExpression: { pacoteId: { $type: 'objectId' } } })

const AgendaModel = mongoose.models.agendas || mongoose.model('agendas', agendaSchema);

export default AgendaModel;