const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

export async function handler() {
  return {
    statusCode: 501,
    headers: HEADERS,
    body: JSON.stringify({
      ok: false,
      error: 'not_available',
      message: '静态部署不支持本地重建；请在 GitHub Actions 手动运行 aggregate workflow。',
    }),
  };
}
