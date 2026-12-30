/** Só recebe /api/*: repassa para a API. O resto é servido direto dos arquivos do build. */
export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const target = new URL(url.pathname + url.search, env.API_ORIGIN)
    const headers = new Headers(request.headers)
    // Para o navegador é o mesmo domínio. Sem remover, o Spring veria outra origem e o CORS daria 403.
    headers.delete('Origin')
    try {
      return await fetch(new Request(target, {
        method: request.method,
        headers,
        body: request.body,
        redirect: 'manual',
      }))
    } catch {
      return Response.json({ message: 'Serviço indisponível. Tente de novo em instantes.' }, { status: 502 })
    }
  },
}
