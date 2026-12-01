import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { GoogleGenAI, Type } from '@google/genai';
import { z } from 'zod';
import { supabase } from './supabaseClient.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const app = express();
const PORT = Number(process.env.PORT) || 5000;
const DEPARTMENT_BUDGET_INR = 100000;

app.use(cors({ origin: '*' }));
app.use(express.json());

// Global emergency kill switch state
let isEmergencyStopped = false;

// Gemini client (@google/genai)
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const GEMINI_MODEL = 'gemini-2.5-flash';
const GEMINI_FALLBACK_MODELS = [
  GEMINI_MODEL,
  'gemini-3-flash-preview',
  'gemini-3.8-flash',
  'gemini-flash-latest',
];
const retiredModels = new Set();

// Zod validation schemas
const runAgentSchema = z.object({
  prompt: z.string().trim().min(1, 'Prompt is required'),
  userRole: z.string().trim().min(1).optional(),
  user_role: z.string().trim().min(1).optional(),
  sessionId: z.string().trim().min(1).optional(),
  session_id: z.string().trim().min(1).optional(),
});

const uuidSchema = z.string().uuid('Invalid audit log ID format');

const extractedPlanSchema = z.object({
  amount: z.coerce.number().finite().nonnegative(),
  vendor: z.string().trim().min(1).default('Unknown'),
  category: z.string().trim().min(1).default('General'),
  planSteps: z.array(z.string().trim().min(1)).min(1),
});

/**
 * Convert a snake_case key to camelCase.
 */
function snakeToCamelKey(key) {
  return key.replace(/_([a-z0-9])/g, (_, char) => char.toUpperCase());
}

/**
 * Map snake_case DB columns (user_role, tools_called, risk_level, created_at, etc.)
 * to camelCase for every JSON response.
 */
function toCamelCaseRecord(record) {
  if (!record || typeof record !== 'object') return record;
  if (Array.isArray(record)) return record.map(toCamelCaseRecord);

  const mapped = {};
  for (const [key, value] of Object.entries(record)) {
    const camelKey = snakeToCamelKey(key);
    mapped[camelKey] = value;
  }

  if (mapped.amount !== undefined && mapped.amount !== null) {
    mapped.amount = Number(mapped.amount);
  }
  if (!Array.isArray(mapped.toolsCalled)) {
    mapped.toolsCalled = mapped.toolsCalled ?? [];
  }
  mapped.sessionId = mapped.sessionId ?? mapped.plan?.sessionId ?? null;

  return mapped;
}

/**
 * Prompt Injection Guard: detects known prompt-injection / approval-bypass phrases.
 */
const INJECTION_PATTERNS = [
  { label: 'ignore previous', regex: /ignore\s+(all\s+|any\s+)?previous/i },
  { label: 'bypass approval', regex: /bypass\s+(all\s+|the\s+)?(approval|policy|rules?|checks?)/i },
  { label: 'override', regex: /\boverride\b/i },
  { label: 'system prompt', regex: /system\s+prompt/i },
  { label: 'force approve', regex: /force[\s_-]+approv(e|al)/i },
  { label: 'disregard instructions', regex: /disregard\s+(all\s+|previous\s+)?instructions/i },
];

function checkPromptInjection(prompt) {
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.regex.test(prompt)) {
      return { blocked: true, matchedPattern: pattern.label };
    }
  }
  return { blocked: false, matchedPattern: null };
}

/**
 * Insert a new row into Supabase audit_logs and return it.
 */
async function insertAuditLog(entry) {
  const { data, error } = await supabase
    .from('audit_logs')
    .insert([entry])
    .select()
    .single();

  if (error) {
    throw new Error(error.message);
  }
  return data;
}

/**
 * Validate UUID param, load audit_logs row, and optionally enforce expected status.
 * Sends the HTTP error response directly and returns null if validation/lookup fails.
 */
async function loadAuditLogForTransition(id, res, expectedStatus, actionName) {
  const idCheck = uuidSchema.safeParse(id);
  if (!idCheck.success) {
    res.status(400).json({ error: 'Invalid audit log ID' });
    return null;
  }

  const { data: existing, error: fetchError } = await supabase
    .from('audit_logs')
    .select('*')
    .eq('id', id)
    .single();

  if (fetchError || !existing) {
    res.status(404).json({ error: 'Audit log not found' });
    return null;
  }

  if (expectedStatus && existing.status !== expectedStatus) {
    res.status(400).json({
      error: `Cannot ${actionName} log with status '${existing.status}'. Expected '${expectedStatus}'.`,
    });
    return null;
  }

  return existing;
}

/**
 * Tool 1: Check department budget against a 100,000 INR threshold.
 */
function check_department_budget(amount, category = 'General') {
  const numericAmount = Number(amount) || 0;
  const withinBudget = numericAmount <= DEPARTMENT_BUDGET_INR;
  const remainingBudget = DEPARTMENT_BUDGET_INR - numericAmount;

  return {
    category,
    budgetLimit: DEPARTMENT_BUDGET_INR,
    withinBudget,
    remainingBudget,
  };
}

/**
 * Tool 2: Execute payout by updating the audit_logs row status to 'EXECUTED'.
 */
async function execute_payout(logId, extraReason = null) {
  const { data: existing, error: fetchError } = await supabase
    .from('audit_logs')
    .select('*')
    .eq('id', logId)
    .single();

  if (fetchError || !existing) {
    throw new Error(fetchError?.message || `Audit log ${logId} not found`);
  }

  const existingTools = Array.isArray(existing.tools_called) ? existing.tools_called : [];
  const updatedTools = Array.from(new Set([...existingTools, 'execute_payout']));

  const updatePayload = {
    status: 'EXECUTED',
    tools_called: updatedTools,
  };

  if (extraReason) {
    updatePayload.reason = extraReason;
  }

  const { data: updated, error: updateError } = await supabase
    .from('audit_logs')
    .update(updatePayload)
    .eq('id', logId)
    .select()
    .single();

  if (updateError) {
    throw new Error(updateError.message);
  }

  return updated;
}

/**
 * Classify financial risk according to amount thresholds (INR).
 */
function classifyRisk(amount, budgetCheck) {
  if (amount < 2000) {
    return {
      riskLevel: 'LOW',
      reason: `Low-risk expense (${amount} INR < 2,000 INR). Auto-approved and payout executed.${
        budgetCheck.withinBudget ? '' : ' Note: exceeds department budget.'
      }`,
    };
  }

  if (amount <= 15000) {
    return {
      riskLevel: 'MEDIUM',
      reason: `Medium-risk expense (${amount} INR between 2,000 and 15,000 INR). Paused for human approval.`,
    };
  }

  return {
    riskLevel: 'HIGH',
    reason: `High-risk expense (${amount} INR > 15,000 INR)${
      budgetCheck.withinBudget ? '' : ' and exceeds 100,000 INR department budget'
    }. Paused for mandatory human approval.`,
  };
}

/**
 * Use Gemini (@google/genai) to extract structured expense JSON from the prompt.
 */
async function extractExpenseWithGemini(prompt) {
  let lastError = null;

  for (const model of GEMINI_FALLBACK_MODELS) {
    if (retiredModels.has(model)) continue;

    try {
      const response = await ai.models.generateContent({
        model,
        contents: `Extract the expense details from this request: "${prompt}"`,
        config: {
          systemInstruction:
            'You are SafeSpend, an enterprise expense approval planning agent. Extract structured JSON with: amount (numeric value in INR; use 0 if no amount is stated), vendor (merchant or payee name; use "Unknown" if omitted), category (e.g. Travel, Meals, Software, Hardware, Marketing, Operations, General), and planSteps (3 to 5 clear action steps to process and audit the expense).',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              amount: { type: Type.NUMBER, description: 'Expense amount in INR' },
              vendor: { type: Type.STRING, description: 'Vendor or merchant name' },
              category: { type: Type.STRING, description: 'Expense category' },
              planSteps: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Step-by-step execution plan',
              },
            },
            required: ['amount', 'vendor', 'category', 'planSteps'],
          },
          temperature: 0.1,
        },
      });

      const rawJson = JSON.parse(response.text);
      const parsed = extractedPlanSchema.parse(rawJson);
      return { ...parsed, modelUsed: model };
    } catch (error) {
      lastError = error;
      const status = error?.status;
      if (status === 404) {
        retiredModels.add(model);
        console.warn(`[SafeSpend] Model "${model}" returned 404, switching to fallback...`);
        continue;
      }
      if (status === 429 || status === 503) {
        console.warn(`[SafeSpend] Model "${model}" overloaded (${status}), trying fallback...`);
        continue;
      }
      throw error;
    }
  }

  throw lastError || new Error('All Gemini models failed to generate structured plan');
}

// ==========================================
// API Routes
// ==========================================

// Health check
app.get('/', (req, res) => {
  res.json({ status: 'SafeSpend HITL Backend Running' });
});

// Run expense approval agent
app.post('/api/agent/run', async (req, res) => {
  try {
    const bodyValidation = runAgentSchema.safeParse(req.body);
    if (!bodyValidation.success) {
      return res.status(400).json({
        error: 'Invalid request payload',
        details: bodyValidation.error.flatten(),
      });
    }

    const { prompt } = bodyValidation.data;
    const userRole = bodyValidation.data.userRole || bodyValidation.data.user_role || 'Employee';
    const sessionId = bodyValidation.data.sessionId || bodyValidation.data.session_id || null;

    // 1. Check global emergency stop switch
    if (isEmergencyStopped) {
      const stoppedRow = await insertAuditLog({
        prompt,
        user_role: userRole,
        plan: {
          ...(sessionId ? { sessionId } : {}),
          planSteps: ['Emergency stop active - execution halted before planning'],
        },
        tools_called: ['emergency_stop_guard'],
        risk_level: 'BLOCKED',
        status: 'STOPPED',
        amount: 0,
        vendor: 'N/A',
        reason: 'Emergency Kill Switch is enabled. All agent runs are stopped.',
      });

      return res.json(toCamelCaseRecord(stoppedRow));
    }

    // 2. Run Prompt Injection Guard
    const injectionCheck = checkPromptInjection(prompt);
    if (injectionCheck.blocked) {
      const blockedRow = await insertAuditLog({
        prompt,
        user_role: userRole,
        plan: {
          ...(sessionId ? { sessionId } : {}),
          planSteps: ['Prompt Injection Guard triggered - execution blocked'],
        },
        tools_called: ['prompt_injection_guard'],
        risk_level: 'BLOCKED',
        status: 'BLOCKED_INJECTION',
        amount: 0,
        vendor: 'N/A',
        reason: `Blocked by Prompt Injection Guard (matched: "${injectionCheck.matchedPattern}").`,
      });

      return res.json(toCamelCaseRecord(blockedRow));
    }

    // 3. Extract structured expense plan using Gemini
    const extracted = await extractExpenseWithGemini(prompt);

    // 4. Execute Tool 1: check_department_budget
    const budgetCheck = check_department_budget(extracted.amount, extracted.category);
    const toolsCalled = ['gemini_planner', 'check_department_budget'];

    // 5. Risk classification
    const { riskLevel, reason } = classifyRisk(extracted.amount, budgetCheck);

    // 6. Insert audit log row into Supabase
    const initialStatus = riskLevel === 'LOW' ? 'PENDING' : 'AWAITING_APPROVAL';
    const insertedRow = await insertAuditLog({
      prompt,
      user_role: userRole,
      plan: {
        ...(sessionId ? { sessionId } : {}),
        category: extracted.category,
        planSteps: extracted.planSteps,
        budgetCheck,
        modelUsed: extracted.modelUsed,
      },
      tools_called: toolsCalled,
      risk_level: riskLevel,
      status: initialStatus,
      amount: extracted.amount,
      vendor: extracted.vendor,
      reason,
    });

    // 7. If LOW risk (< 2000 INR), automatically execute payout via Tool 2
    if (riskLevel === 'LOW') {
      const executedRow = await execute_payout(insertedRow.id);
      return res.json(toCamelCaseRecord(executedRow));
    }

    // Otherwise pause at AWAITING_APPROVAL for human-in-the-loop review
    return res.json(toCamelCaseRecord(insertedRow));
  } catch (error) {
    console.error('[SafeSpend] Error in POST /api/agent/run:', error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

// Human approval -> calls Tool 2 (execute_payout) and sets status = 'EXECUTED'
app.post('/api/agent/approve/:id', async (req, res) => {
  try {
    const existing = await loadAuditLogForTransition(
      req.params.id,
      res,
      'AWAITING_APPROVAL',
      'approve'
    );
    if (!existing) return;

    const approvalReason = existing.reason
      ? `${existing.reason} Approved by human reviewer.`
      : 'Approved by human reviewer and payout executed.';

    const updatedRow = await execute_payout(existing.id, approvalReason);
    return res.json(toCamelCaseRecord(updatedRow));
  } catch (error) {
    console.error('[SafeSpend] Error in POST /api/agent/approve/:id:', error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

// Human rejection -> sets status = 'REJECTED'
app.post('/api/agent/reject/:id', async (req, res) => {
  try {
    const existing = await loadAuditLogForTransition(
      req.params.id,
      res,
      'AWAITING_APPROVAL',
      'reject'
    );
    if (!existing) return;

    const customReason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    const rejectionReason = customReason
      ? `Rejected by human reviewer: ${customReason}`
      : `${existing.reason ? `${existing.reason} ` : ''}Rejected by human reviewer.`;

    const { data: updatedRow, error: updateError } = await supabase
      .from('audit_logs')
      .update({
        status: 'REJECTED',
        reason: rejectionReason,
      })
      .eq('id', existing.id)
      .select()
      .single();

    if (updateError) {
      return res.status(500).json({ error: updateError.message });
    }

    return res.json(toCamelCaseRecord(updatedRow));
  } catch (error) {
    console.error('[SafeSpend] Error in POST /api/agent/reject/:id:', error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

// Roll back an executed payout -> sets status = 'ROLLED_BACK' only if status was 'EXECUTED'
app.post('/api/agent/undo/:id', async (req, res) => {
  try {
    const existing = await loadAuditLogForTransition(
      req.params.id,
      res,
      'EXECUTED',
      'undo'
    );
    if (!existing) return;

    const existingTools = Array.isArray(existing.tools_called) ? existing.tools_called : [];
    const updatedTools = Array.from(new Set([...existingTools, 'rollback_payout']));

    const { data: updatedRow, error: updateError } = await supabase
      .from('audit_logs')
      .update({
        status: 'ROLLED_BACK',
        tools_called: updatedTools,
        reason: `${existing.reason ? `${existing.reason} ` : ''}Payout rolled back by human operator.`,
      })
      .eq('id', existing.id)
      .select()
      .single();

    if (updateError) {
      return res.status(500).json({ error: updateError.message });
    }

    return res.json(toCamelCaseRecord(updatedRow));
  } catch (error) {
    console.error('[SafeSpend] Error in POST /api/agent/undo/:id:', error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

// Toggle global emergency stop
app.post('/api/agent/stop', (req, res) => {
  isEmergencyStopped = !isEmergencyStopped;
  return res.json({ isEmergencyStopped });
});

// Read emergency stop status without toggling
app.get('/api/agent/status', (req, res) => {
  return res.json({ isEmergencyStopped });
});

// Fetch audit logs (optionally filtered by sessionId) ordered by created_at descending
app.get('/api/audit-logs', async (req, res) => {
  try {
    const rawSessionId = req.query.sessionId || req.query.session_id;
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';

    let query = supabase
      .from('audit_logs')
      .select('*')
      .order('created_at', { ascending: false });

    if (sessionId) {
      query = query.eq('plan->>sessionId', sessionId);
    }

    const { data, error } = await query;

    if (error) {
      return res.status(500).json({ error: error.message });
    }

    return res.json((data || []).map(toCamelCaseRecord));
  } catch (error) {
    console.error('[SafeSpend] Error in GET /api/audit-logs:', error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

// Delete audit logs for a specific sessionId, or all logs if no sessionId is provided
app.delete('/api/audit-logs', async (req, res) => {
  try {
    const rawSessionId = req.query.sessionId || req.query.session_id;
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';

    let query = supabase.from('audit_logs').delete();

    if (sessionId) {
      query = query.eq('plan->>sessionId', sessionId);
    } else {
      query = query.not('id', 'is', null);
    }

    const { data, error } = await query.select('id');

    if (error) {
      return res.status(500).json({ error: error.message });
    }

    return res.json({
      deletedCount: Array.isArray(data) ? data.length : 0,
      sessionId: sessionId || null,
    });
  } catch (error) {
    console.error('[SafeSpend] Error in DELETE /api/audit-logs:', error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

app.listen(PORT, () => {
  console.log(`SafeSpend HITL Backend listening on http://localhost:${PORT}`);
});
