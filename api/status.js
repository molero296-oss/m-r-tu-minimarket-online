import { createClient } from '@supabase/supabase-js';

const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

export default async function handler(req, res) {
  const { id, token } = req.query || {};
  if (!/^\d+$/.test(String(id)) || !/^[0-9a-f]{32}$/.test(String(token))) return res.status(400).json({ error: 'Datos inválidos' });
  const { data } = await sb.from('orders').select('status').eq('id', id).eq('token', token).maybeSingle();
  if (!data) return res.status(404).json({ error: 'No encontrado' });
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ status: data.status });
}
