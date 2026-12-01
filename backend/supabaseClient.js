import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

// @supabase/supabase-js appends /rest/v1 automatically, so normalize if SUPABASE_URL includes it
const rawSupabaseUrl = process.env.SUPABASE_URL?.trim() || '';
const supabaseUrl = rawSupabaseUrl.replace(/\/rest\/v1\/?$/i, '');
const supabaseServiceKey = process.env.SUPABASE_SERVICE_KEY?.trim() || '';

if (!supabaseUrl || !supabaseServiceKey) {
  console.warn('[SafeSpend] Missing SUPABASE_URL or SUPABASE_SERVICE_KEY in .env');
}

export const supabase = createClient(supabaseUrl, supabaseServiceKey);

export default supabase;
