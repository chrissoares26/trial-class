export async function readForm(req, res) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') {
    res.writeHead(415).end();
    return;
  }
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 8192) {
      res.writeHead(413, { Connection: 'close' }).end();
      return;
    }
  }
  return new URLSearchParams(body);
}
