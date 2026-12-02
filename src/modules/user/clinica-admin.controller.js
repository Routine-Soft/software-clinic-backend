import { ClinicaAdminService } from './clinica-admin.service.js'
import { ClinicaMetricasService } from './clinica-metricas.service.js'
import { acessoDaClinica } from '../assinatura/assinatura.service.js'

function comAcesso(assinatura) {
    return { ...assinatura.toJSON(), acesso: acessoDaClinica(assinatura) }
}

export const ClinicaAdminController = {
    async resumo(req, reply) {
        const resumo = await ClinicaAdminService.obterResumo()
        return reply.send({ data: resumo })
    },

    async receita(req, reply) {
        const receita = await ClinicaAdminService.obterReceita(req.query?.periodo)
        return reply.send({ data: receita })
    },

    async listar(req, reply) {
        const admins = await ClinicaAdminService.listar(req.query?.busca)
        return reply.send({ data: admins })
    },

    // Relatório da clínica só para o super_admin: profissões, atendimentos, preços, faturamento e repasses.
    async metricas(req, reply) {
        const metricas = await ClinicaMetricasService.obter(req.params.id)
        return reply.send({ data: metricas })
    },

    async historicoDePagamentos(req, reply) {
        const pagamentos = await ClinicaAdminService.historicoDePagamentos(req.params.id)
        return reply.send({ data: pagamentos })
    },

    async criar(req, reply) {
        const admin = await ClinicaAdminService.criar(req.body)
        return reply.code(201).send({ data: admin, message: 'Administrador cadastrado com sucesso' })
    },

    async editar(req, reply) {
        const admin = await ClinicaAdminService.editar(req.params.id, req.body)
        return reply.send({ data: admin, message: 'Administrador atualizado com sucesso' })
    },

    async apagar(req, reply) {
        await ClinicaAdminService.apagar(req.params.id)
        return reply.send({ data: null, message: 'Administrador removido com sucesso' })
    },

    async trocarPlano(req, reply) {
        const assinatura = await ClinicaAdminService.trocarPlano(req.params.id, req.body?.planoId)
        return reply.send({ data: comAcesso(assinatura), message: 'Plano atualizado com sucesso' })
    },

    async pagamentoManual(req, reply) {
        const assinatura = await ClinicaAdminService.pagamentoManual(req.params.id, req.body)
        return reply.send({ data: comAcesso(assinatura), message: 'Pagamento confirmado e assinatura renovada' })
    },

    async redefinirSenha(req, reply) {
        await ClinicaAdminService.redefinirSenha(req.params.id, req.body?.novaSenha)
        return reply.send({ data: null, message: 'Senha redefinida. Passe a nova senha ao administrador da clínica.' })
    },


    async estenderTeste(req, reply) {
        const assinatura = await ClinicaAdminService.estenderTeste(req.params.id)
        return reply.send({ data: comAcesso(assinatura), message: 'Teste estendido por mais 3 dias' })
    },

    async definirRevogacao(req, reply) {
        const assinatura = await ClinicaAdminService.definirRevogacao(req.params.id, req.body?.revogado)
        return reply.send({
            data: comAcesso(assinatura),
            message: req.body?.revogado ? 'Acesso revogado' : 'Acesso restabelecido',
        })
    },
}
