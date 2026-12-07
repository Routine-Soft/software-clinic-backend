import crypto from 'node:crypto'

// Criptografia do Access Token do Mercado Pago de cada clínica (AES-256-GCM). A chave é derivada do JWT_SECRET:
// trocar o JWT_SECRET obriga as clínicas a colar o token de novo.
function chave() {
    if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET não configurado')
    return Buffer.from(crypto.hkdfSync('sha256', process.env.JWT_SECRET, 'sonelia', 'mercadopago-da-clinica', 32))
}

export function cifrar(texto) {
    const iv = crypto.randomBytes(12)
    const cifra = crypto.createCipheriv('aes-256-gcm', chave(), iv)
    const dados = Buffer.concat([cifra.update(String(texto), 'utf8'), cifra.final()])
    return [iv, cifra.getAuthTag(), dados].map((b) => b.toString('base64url')).join('.')
}

export function decifrar(guardado) {
    if (!guardado) return null
    try {
        const [iv, tag, dados] = String(guardado).split('.').map((p) => Buffer.from(p, 'base64url'))
        const decifra = crypto.createDecipheriv('aes-256-gcm', chave(), iv)
        decifra.setAuthTag(tag)
        return Buffer.concat([decifra.update(dados), decifra.final()]).toString('utf8')
    } catch {
        return null
    }
}
