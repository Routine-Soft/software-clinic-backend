function tabelaDTO(tabela) {
    if (!Array.isArray(tabela)) return []
    return tabela.map((linha) => ({
        convenioId: linha?.convenioId,
        preco: linha?.preco,
        comissao: linha?.comissao ?? 0,
        comissaoTipo: linha?.comissaoTipo ?? 'percentual',
    }))
}

// O `modulo` não vem da tela: só o sistema marca os serviços padrão das avaliações.
export function createServicoDTO(body) {
    return {
        nome: body.nome,
        preco: body.preco,
        comissao: body.comissao ?? 0,
        comissaoTipo: body.comissaoTipo ?? 'percentual',
        tabelaConvenios: tabelaDTO(body.tabelaConvenios),
    }
}

export function updateServicoDTO(body) {
    const allowed = ['nome', 'preco', 'comissao', 'comissaoTipo', 'tabelaConvenios']
    const dto = Object.fromEntries(
        Object.entries(body).filter(([key]) => allowed.includes(key))
    )
    if ('tabelaConvenios' in dto) dto.tabelaConvenios = tabelaDTO(dto.tabelaConvenios)
    return dto
}
