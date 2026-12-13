import mongoose from 'mongoose'

const servicoSchema = new mongoose.Schema({
    // O nome é livre: a clínica escreve "Consulta avulsa", "Pacote mensal"... quem decide se é pacote é `atendimentos`.
    nome: { type: String, required: true },
    // Quantos atendimentos o serviço dá direito. 1 = consulta avulsa (cada agendamento tem o seu pagamento).
    // Mais de 1 = pacote: o paciente paga tudo de uma vez e vai usando as sessões (ver módulo `pacote`).
    atendimentos: { type: Number, default: 1, min: 1 },
    // Preço total do serviço (no pacote, o valor do pacote inteiro) e comissão do atendimento particular. A comissão
    // é o que o profissional recebe por atendimento realizado: um valor em reais ('valor') ou um percentual do valor
    // cobrado ('percentual'); no pacote, sobre o valor de cada sessão (preço ÷ atendimentos).
    preco: { type: Number, required: true },
    // Preço no cartão (crédito ou débito), quando a clínica cobra diferente. null = o mesmo preço para tudo.
    precoCartao: { type: Number, default: null, min: 0 },
    // Serviço padrão do sistema, criado sozinho em cada clínica para a avaliação deste módulo (não pode ser excluído).
    // null = serviço cadastrado pela clínica.
    modulo: { type: String, enum: ['nr01', 'neuropsicologica', null], default: null },
    comissao: { type: Number, default: 0, min: 0 },
    comissaoTipo: { type: String, enum: ['valor', 'percentual'], default: 'percentual' },

    // Cada convênio pode ter preço e comissão próprios para este serviço. Convênio sem linha aqui usa a regra particular.
    tabelaConvenios: {
        type: [new mongoose.Schema({
            convenioId: { type: mongoose.Schema.Types.ObjectId, ref: 'convenios', required: true },
            preco: { type: Number, required: true, min: 0 },
            comissao: { type: Number, default: 0, min: 0 },
            comissaoTipo: { type: String, enum: ['valor', 'percentual'], default: 'percentual' },
        }, { _id: false })],
        default: [],
    },

    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'users', required: true, index: true },

}, { timestamps: true });

servicoSchema.index({ tenantId: 1, nome: 1 }, { unique: true })

const ServicoModel = mongoose.models.servicos || mongoose.model('servicos', servicoSchema);

export default ServicoModel;