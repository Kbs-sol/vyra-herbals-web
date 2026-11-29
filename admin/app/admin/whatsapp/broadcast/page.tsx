'use client';

/**
 * WhatsApp Bulk Promotional Sender — Anti-Ban Compliant Excel & CSV Campaigns.
 *
 * Features:
 *   1. Lossless Excel (.xlsx / .xls / .ods) & CSV (.csv / .tsv) upload + paste support,
 *      with numeric precision preservation (prevents Excel scientific notation truncation)
 *      and smart data-driven Name & Phone column auto-detection.
 *   2. Live Meta Business Manager template picker (fetches APPROVED templates, supports
 *      positional {{1}}, named {{customer_name}}, and 0-parameter templates) + 1-click
 *      Single Test Message sender to verify template delivery before launching a blast.
 *   3. Automatic Pre-Flight Meta Anti-Ban Compliance Check (`/api/whatsapp/admin/bulk/check`):
 *      - Normalizes Indian numbers & rejects US (+1) / invalid numbers with exact reasons
 *      - Automatically excludes all STOP opt-outs (users + historical_leads)
 *      - Enforces configurable frequency cooldown (default 14 days) with 1-click override for testing
 *      - Reports live WABA Quality Rating, 24h Messaging Tier & Vercel config status
 *   4. Paced chunked execution (`/api/whatsapp/admin/bulk/send-batch`):
 *      - Sends in small 8-recipient chunks (~2.2s jitter per message ≈ 20-25/min)
 *      - Inline confirmation (no browser window.confirm blockers), Pause / Resume / Stop,
 *        and automatic Circuit Breaker on #131048/#131031/#135000
 *      - Exportable CSV of unsent/skipped rows for multi-day tier splitting
 *   5. Persistent Campaign History from Postgres (`campaigns` & `campaign_recipients`).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import AdminLayoutWrapper from '../../components/AdminLayoutWrapper';
import ModeBanner from '../_components/ModeBanner';

interface MetaTemplateComponent {
  type: string;
  text?: string;
}

interface MetaTemplate {
  name: string;
  status: string;
  language: string;
  category: string;
  parameter_format?: string;
  components?: MetaTemplateComponent[];
}

interface PhoneHealth {
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: string;
  messaging_limit_tier?: string;
  status?: string;
}

interface RawRow {
  [key: string]: string;
}

interface CheckResult {
  whatsapp_enabled?: boolean;
  missing_env?: string[];
  total_uploaded: number;
  eligible: Array<{ phone: string; name: string }>;
  excluded_opt_out: Array<{ phone: string; name: string }>;
  excluded_cooldown: Array<{ phone: string; name: string; last_sent_at: string }>;
  excluded_duplicate: Array<{ phone: string; name: string }>;
  invalid: Array<{ rawPhone: string; name: string; reason: string }>;
  sent_last_24h: number;
  tier_limit: number;
  safe_daily_cap: number;
  safe_remaining_24h: number;
  phone_health: PhoneHealth | null;
}

interface SendLogEntry {
  phone: string;
  name: string;
  status: 'sent' | 'failed' | 'opted_out' | 'skipped';
  error?: string;
}

interface CampaignRecord {
  id: number;
  name: string;
  template_name: string;
  audience_segment: string;
  audience_count: number;
  sent_count: number;
  failed_count: number;
  opt_out_excluded: number;
  freq_cap_excluded: number;
  status: string;
  created_at: string;
  sent_at: string | null;
}

interface CampaignRecipientRow {
  id: number;
  customer_phone: string;
  customer_name?: string;
  send_status: string;
  created_at: string;
}

type AuditFilterTab = 'eligible' | 'cooldown' | 'opt_out' | 'invalid';

const FALLBACK_TEMPLATES = [
  { name: 'target_customers', label: 'target_customers (Verified Promo — 1 param: Name)' },
  { name: 'welcome_promo_3hr', label: 'welcome_promo_3hr (Promo — 1 param: Name)' },
  { name: 'feedback_request', label: 'feedback_request (2 params: Name, Order ID)' },
  { name: 'reorder_reminder', label: 'reorder_reminder (Repurchase nudge)' },
];

const CHUNK_SIZE = 8;

const PHONE_HEADER_HINTS = [
  'phone',
  'mobile',
  'mobilenumber',
  'phonenumber',
  'whatsapp',
  'whatsappnumber',
  'contact',
  'contactnumber',
  'contactno',
  'mob',
  'mobno',
  'phno',
  'ph',
  'number',
  'num',
  'tel',
  'cell',
  'wa',
];

const NAME_HEADER_HINTS = [
  'name',
  'fullname',
  'customername',
  'firstname',
  'customer',
  'buyer',
  'client',
  'person',
  'lead',
  'recipient',
];

/**
 * Converts a raw SheetJS cell value to a clean string without Excel scientific notation.
 */
function cellToCleanString(cell: unknown): string {
  if (cell === null || cell === undefined) return '';
  if (typeof cell === 'number') {
    if (!Number.isFinite(cell)) return '';
    if (Number.isInteger(cell) || Math.abs(cell - Math.round(cell)) < 1e-6) {
      return Math.round(cell).toFixed(0);
    }
    return String(cell);
  }
  return String(cell).trim();
}

/**
 * Checks whether a cell string looks like a plausible Indian mobile number.
 */
function looksLikeIndianPhone(raw: string): boolean {
  let s = raw.trim();
  if (!s) return false;
  if (/^[+]?\d+\.0+$/.test(s)) s = s.replace(/\.0+$/, '');
  const digits = s.replace(/\D/g, '');
  if (digits.length === 10 && /^[6-9]/.test(digits)) return true;
  if (digits.length === 11 && digits.startsWith('0') && /^[6-9]/.test(digits.slice(1))) return true;
  if (digits.length === 12 && digits.startsWith('91') && /^[6-9]/.test(digits.slice(2))) return true;
  if (digits.length === 13 && digits.startsWith('091') && /^[6-9]/.test(digits.slice(3))) return true;
  if (digits.length === 14 && digits.startsWith('0091') && /^[6-9]/.test(digits.slice(4))) return true;
  return false;
}

function headerHintScore(header: string, hints: string[]): number {
  const norm = header.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!norm) return 0;
  for (let i = 0; i < hints.length; i++) {
    if (norm === hints[i]) return 20 - Math.min(i, 10);
  }
  for (let i = 0; i < hints.length; i++) {
    if (hints[i].length >= 3 && norm.includes(hints[i])) return 8;
  }
  return 0;
}

/**
 * Parses a raw 2D spreadsheet matrix into headers, rows, and smartly detected Name & Phone columns.
 * Handles title banner rows, headerless sheets, 1-column phone lists, and custom column labels.
 */
function parseSpreadsheetMatrix(matrix: unknown[][]): {
  headers: string[];
  rows: RawRow[];
  nameCol: string;
  phoneCol: string;
} {
  const nonEmptyRows = matrix
    .map((row) => (Array.isArray(row) ? row.map(cellToCleanString) : []))
    .filter((row) => row.some((c) => c !== ''));

  if (nonEmptyRows.length === 0) {
    return { headers: [], rows: [], nameCol: '', phoneCol: '' };
  }

  // Skip leading single-cell title banner rows when the actual table below has multiple columns
  const inspectWindow = nonEmptyRows.slice(0, 10);
  const maxNonEmptyInWindow = Math.max(
    ...inspectWindow.map((r) => r.filter((c) => c !== '').length),
    1
  );
  let headerIdx = 0;
  if (maxNonEmptyInWindow >= 2) {
    while (
      headerIdx < inspectWindow.length - 1 &&
      nonEmptyRows[headerIdx].filter((c) => c !== '').length < 2
    ) {
      headerIdx++;
    }
  }

  const colCount = Math.max(
    ...nonEmptyRows.slice(headerIdx, headerIdx + 50).map((r) => r.length),
    1
  );

  const candidateHeaderRow = Array.from(
    { length: colCount },
    (_, idx) => nonEmptyRows[headerIdx]?.[idx] ?? ''
  );
  const firstRowHasPhone = candidateHeaderRow.some((c) => looksLikeIndianPhone(c));

  let cols: string[];
  let dataStartIdx: number;

  if (firstRowHasPhone) {
    cols = Array.from({ length: colCount }, (_, idx) => `Column_${idx + 1}`);
    dataStartIdx = headerIdx;
  } else {
    const used = new Map<string, number>();
    cols = candidateHeaderRow.map((raw, idx) => {
      const base = raw || `Column_${idx + 1}`;
      const count = used.get(base) || 0;
      used.set(base, count + 1);
      return count === 0 ? base : `${base} (${count + 1})`;
    });
    dataStartIdx = headerIdx + 1;
  }

  const rows: RawRow[] = [];
  for (let i = dataStartIdx; i < nonEmptyRows.length; i++) {
    const r = nonEmptyRows[i];
    const obj: RawRow = {};
    let hasAny = false;
    cols.forEach((col, cIdx) => {
      const val = r[cIdx] ?? '';
      if (val) hasAny = true;
      obj[col] = val;
    });
    if (hasAny) rows.push(obj);
  }

  // Score columns by actual values across the first 40 data rows + header hints
  const sampleRows = rows.slice(0, 40);
  let bestPhoneCol = cols[0] || '';
  let bestPhoneScore = -1;

  for (const col of cols) {
    let phoneHits = 0;
    for (const r of sampleRows) {
      if (looksLikeIndianPhone(r[col] || '')) phoneHits++;
    }
    // Strongly prioritize actual phone data over header text guesses
    const score = phoneHits * 100 + headerHintScore(col, PHONE_HEADER_HINTS);
    if (score > bestPhoneScore) {
      bestPhoneScore = score;
      bestPhoneCol = col;
    }
  }

  // Detect name column from non-phone columns (leave blank for single-column phone-only lists)
  let bestNameCol = '';
  const nonPhoneCols = cols.filter((c) => c !== bestPhoneCol);
  if (nonPhoneCols.length > 0) {
    let bestNameScore = -1;
    for (const col of nonPhoneCols) {
      let alphaHits = 0;
      let emailOrNumHits = 0;
      for (const r of sampleRows) {
        const val = (r[col] || '').trim();
        if (!val) continue;
        if (val.includes('@') || /^\d+$/.test(val)) {
          emailOrNumHits++;
        } else if (/[a-zA-Z]{2,}/.test(val)) {
          alphaHits++;
        }
      }
      const hint = headerHintScore(col, NAME_HEADER_HINTS);
      const score = hint * 10 + alphaHits * 3 - emailOrNumHits * 2;
      if (score > bestNameScore) {
        bestNameScore = score;
        bestNameCol = col;
      }
    }
  }

  return { headers: cols, rows, nameCol: bestNameCol, phoneCol: bestPhoneCol };
}

function formatTierLabel(tier?: string): string {
  if (!tier) return 'Unknown Tier';
  return tier.replace('TIER_', '') + ' / 24h';
}

function getTemplateBody(tpl?: MetaTemplate): string {
  if (!tpl?.components) return '';
  const bodyComp = tpl.components.find((c) => c.type?.toUpperCase() === 'BODY');
  return bodyComp?.text || '';
}

function extractTemplatePlaceholders(
  bodyText: string,
  parameterFormat?: string
): { count: number; namedParams: string[] } {
  if (!bodyText) return { count: 0, namedParams: [] };
  const tokens = Array.from(bodyText.matchAll(/\{\{([a-zA-Z0-9_]+)\}\}/g)).map((m) => m[1]);
  if (tokens.length === 0) return { count: 0, namedParams: [] };

  const hasNonNumeric = tokens.some((t) => !/^\d+$/.test(t));
  if (parameterFormat?.toUpperCase() === 'NAMED' || hasNonNumeric) {
    const uniqueOrdered: string[] = [];
    for (const t of tokens) {
      if (!uniqueOrdered.includes(t)) uniqueOrdered.push(t);
    }
    return { count: uniqueOrdered.length, namedParams: uniqueOrdered };
  }

  let maxIdx = 0;
  for (const t of tokens) {
    const n = parseInt(t, 10);
    if (n > maxIdx) maxIdx = n;
  }
  return { count: maxIdx, namedParams: [] };
}

function downloadCsv(filename: string, rows: Array<Record<string, string>>) {
  if (!rows.length) return;
  const headers = Object.keys(rows[0]);
  const esc = (v: string) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [
    headers.map(esc).join(','),
    ...rows.map((r) => headers.map((h) => esc(r[h] ?? '')).join(',')),
  ];
  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export default function WhatsAppBulkPage() {
  const [tab, setTab] = useState<'send' | 'history' | 'rules'>('send');

  // Meta WABA & server config state
  const [metaTemplates, setMetaTemplates] = useState<MetaTemplate[]>([]);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [whatsappEnabled, setWhatsappEnabled] = useState<boolean>(true);
  const [missingEnv, setMissingEnv] = useState<string[]>([]);
  const [phoneHealth, setPhoneHealth] = useState<PhoneHealth | null>(null);
  const [sentLast24h, setSentLast24h] = useState<number>(0);
  const [loadingMeta, setLoadingMeta] = useState(true);

  // Campaign config
  const [campaignName, setCampaignName] = useState(
    () => `Promo Blast - ${new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}`
  );
  const [selectedTemplate, setSelectedTemplate] = useState('target_customers');
  const [customTemplate, setCustomTemplate] = useState('');
  const [extraParams, setExtraParams] = useState<string[]>([]);
  const [fallbackName, setFallbackName] = useState('Valued Customer');

  // Anti-ban settings
  const [cooldownDays, setCooldownDays] = useState<number>(14);
  const [delayMs, setDelayMs] = useState<number>(2200);
  const [respectDailyCap, setRespectDailyCap] = useState<boolean>(true);

  // Parsed spreadsheet data
  const [fileName, setFileName] = useState('');
  const [headers, setHeaders] = useState<string[]>([]);
  const [rawRows, setRawRows] = useState<RawRow[]>([]);
  const [nameCol, setNameCol] = useState('');
  const [phoneCol, setPhoneCol] = useState('');
  const [pasteText, setPasteText] = useState('');

  // Pre-flight compliance check state
  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<CheckResult | null>(null);
  const [checkError, setCheckError] = useState('');
  const [auditTab, setAuditTab] = useState<AuditFilterTab>('eligible');
  const checkSeqRef = useRef(0);

  // Inline confirmation & action errors (no browser window.confirm / alert)
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [actionError, setActionError] = useState('');

  // Single test message widget state
  const [testPhone, setTestPhone] = useState('');
  const [testName, setTestName] = useState('Vijay');
  const [sendingTest, setSendingTest] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; msg: string } | null>(null);

  // Sending execution state
  const [isSending, setIsSending] = useState(false);
  const isSendingRef = useRef(false);
  const [isPaused, setIsPaused] = useState(false);
  const pauseRef = useRef(false);
  const stopRef = useRef(false);
  const [progress, setProgress] = useState({ done: 0, total: 0, sent: 0, failed: 0, skipped: 0 });
  const [sendLog, setSendLog] = useState<SendLogEntry[]>([]);
  const [haltBanner, setHaltBanner] = useState('');
  const [remainingAfterCap, setRemainingAfterCap] = useState<Array<{ phone: string; name: string }>>([]);

  // History state
  const [campaigns, setCampaigns] = useState<CampaignRecord[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [expandedCampaignId, setExpandedCampaignId] = useState<number | null>(null);
  const [campaignRecipients, setCampaignRecipients] = useState<Record<number, CampaignRecipientRow[]>>({});

  // Load live Meta templates & phone health on mount
  const loadMetaOverview = async () => {
    setLoadingMeta(true);
    try {
      const res = await fetch('/api/whatsapp/admin/templates', { credentials: 'include' });
      const data = await res.json().catch(() => ({}));
      if (typeof data.whatsapp_enabled === 'boolean') setWhatsappEnabled(data.whatsapp_enabled);
      if (Array.isArray(data.missing_env)) setMissingEnv(data.missing_env);
      setMetaError(data.meta_error || null);

      if (Array.isArray(data.meta_templates) && data.meta_templates.length > 0) {
        const approved = data.meta_templates.filter((t: MetaTemplate) => t.status === 'APPROVED');
        setMetaTemplates(approved);
        const promo =
          approved.find((t: MetaTemplate) => t.name === 'target_customers') ||
          approved.find(
            (t: MetaTemplate) =>
              t.category === 'MARKETING' &&
              extractTemplatePlaceholders(getTemplateBody(t), t.parameter_format).count >= 1
          ) ||
          approved.find((t: MetaTemplate) => t.category === 'MARKETING') ||
          approved[0];
        if (promo) setSelectedTemplate(promo.name);
      }
      if (data.phone_health) setPhoneHealth(data.phone_health);
      if (typeof data.sent_last_24h === 'number') setSentLast24h(data.sent_last_24h);
    } catch {
      // Non-fatal
    } finally {
      setLoadingMeta(false);
    }
  };

  const loadCampaignHistory = async () => {
    setLoadingHistory(true);
    try {
      const res = await fetch('/api/whatsapp/admin/bulk/send-batch', { credentials: 'include' });
      const data = await res.json().catch(() => ({}));
      if (Array.isArray(data.campaigns)) setCampaigns(data.campaigns);
    } catch {
      // Non-fatal
    } finally {
      setLoadingHistory(false);
    }
  };

  useEffect(() => {
    loadMetaOverview();
    loadCampaignHistory();
  }, []);

  const effectiveTemplate = customTemplate.trim() || selectedTemplate;
  const activeMetaTemplate = useMemo(
    () => metaTemplates.find((t) => t.name === effectiveTemplate),
    [metaTemplates, effectiveTemplate]
  );
  const activeBodyText = useMemo(() => getTemplateBody(activeMetaTemplate), [activeMetaTemplate]);
  const placeholderInfo = useMemo(
    () => extractTemplatePlaceholders(activeBodyText, activeMetaTemplate?.parameter_format),
    [activeBodyText, activeMetaTemplate?.parameter_format]
  );
  // If live Meta metadata confirms 0 placeholders, omit name param; otherwise default to 1st param = Name
  const includeNameParam = activeMetaTemplate ? placeholderInfo.count > 0 : true;
  const extraSlotCount = Math.max(0, placeholderInfo.count - 1);

  useEffect(() => {
    setExtraParams((prev) => {
      if (prev.length === extraSlotCount) return prev;
      return Array.from({ length: extraSlotCount }, (_, idx) => prev[idx] ?? '');
    });
  }, [extraSlotCount]);

  // Parse uploaded Excel (.xlsx/.xls/.ods) or CSV file with raw: true (lossless phone digits!)
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileName(file.name);
    setCheckResult(null);
    setCheckError('');
    setActionError('');
    setConfirmOpen(false);
    setPasteText('');

    try {
      const buf = await file.arrayBuffer();
      const workbook = XLSX.read(buf, { type: 'array' });
      const firstSheet = workbook.SheetNames[0];
      if (!firstSheet) {
        setCheckError('The uploaded file has no sheets.');
        return;
      }

      const sheet = workbook.Sheets[firstSheet];
      const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
        header: 1,
        defval: '',
        raw: true,
      });

      const parsed = parseSpreadsheetMatrix(matrix);
      if (parsed.rows.length === 0) {
        setCheckError('No data rows found in the uploaded file.');
        return;
      }

      setHeaders(parsed.headers);
      setRawRows(parsed.rows);
      setNameCol(parsed.nameCol);
      setPhoneCol(parsed.phoneCol);
    } catch (err: any) {
      setCheckError(`Could not read file: ${err?.message || 'Unsupported format'}`);
    }
  };

  // Parse pasted "Name, Phone" or "Phone" lines
  const handlePaste = (text: string) => {
    setPasteText(text);
    setCheckResult(null);
    setCheckError('');
    setActionError('');
    setConfirmOpen(false);
    setFileName('');

    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) {
      setHeaders([]);
      setRawRows([]);
      setNameCol('');
      setPhoneCol('');
      return;
    }

    const rows: RawRow[] = [];
    for (const line of lines) {
      const parts = line.split(/[,\t|;]+/).map((p) => p.trim().replace(/^["']|["']$/g, ''));
      if (parts.length >= 2) {
        const firstIsPhone = looksLikeIndianPhone(parts[0]) && !looksLikeIndianPhone(parts[1]);
        rows.push({
          Name: firstIsPhone ? parts[1] : parts[0],
          Phone: firstIsPhone ? parts[0] : parts[1],
        });
      } else {
        rows.push({ Name: '', Phone: parts[0] });
      }
    }
    setHeaders(['Name', 'Phone']);
    setRawRows(rows);
    setNameCol('Name');
    setPhoneCol('Phone');
  };

  const mappedRecipients = useMemo(() => {
    if (!phoneCol || rawRows.length === 0) return [];
    return rawRows.map((row) => ({
      name: nameCol ? String(row[nameCol] ?? '').trim() : '',
      phone: String(row[phoneCol] ?? '').trim(),
    }));
  }, [rawRows, nameCol, phoneCol]);

  // Compliance Audit (auto-triggered on upload/mapping/cooldown change & runnable manually)
  const runComplianceCheck = useCallback(
    async (overrideCooldown?: number) => {
      if (!mappedRecipients.length) {
        setCheckResult(null);
        return;
      }
      const seq = ++checkSeqRef.current;
      const effectiveCooldown = typeof overrideCooldown === 'number' ? overrideCooldown : cooldownDays;

      setChecking(true);
      setCheckError('');
      setActionError('');
      setConfirmOpen(false);
      setRemainingAfterCap([]);

      try {
        const res = await fetch('/api/whatsapp/admin/bulk/check', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recipients: mappedRecipients,
            cooldown_days: effectiveCooldown,
            fallback_name: fallbackName,
          }),
        });
        const data = await res.json();
        if (seq !== checkSeqRef.current) return; // Ignore stale response
        if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);

        setCheckResult(data);
        if (typeof data.whatsapp_enabled === 'boolean') setWhatsappEnabled(data.whatsapp_enabled);
        if (Array.isArray(data.missing_env)) setMissingEnv(data.missing_env);
        if (data.phone_health) setPhoneHealth(data.phone_health);
        if (typeof data.sent_last_24h === 'number') setSentLast24h(data.sent_last_24h);

        // Auto-select the most useful inspection tab when eligible is 0 so user sees WHY immediately
        if (data.eligible?.length > 0) {
          setAuditTab('eligible');
        } else if (data.excluded_cooldown?.length > 0) {
          setAuditTab('cooldown');
        } else if (data.invalid?.length > 0 || data.excluded_duplicate?.length > 0) {
          setAuditTab('invalid');
        } else if (data.excluded_opt_out?.length > 0) {
          setAuditTab('opt_out');
        }
      } catch (err: any) {
        if (seq !== checkSeqRef.current) return;
        setCheckError(err?.message || 'Compliance check failed');
      } finally {
        if (seq === checkSeqRef.current) setChecking(false);
      }
    },
    [mappedRecipients, cooldownDays, fallbackName]
  );

  // Automatically run compliance check whenever recipients, column mapping, fallback name, or cooldown changes
  useEffect(() => {
    if (isSendingRef.current) return;
    if (mappedRecipients.length === 0) {
      setCheckResult(null);
      return;
    }
    const timer = setTimeout(() => {
      if (!isSendingRef.current) {
        runComplianceCheck();
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [mappedRecipients, cooldownDays, runComplianceCheck]);

  // Sample rendered preview using first eligible recipient
  const samplePreviewText = useMemo(() => {
    const sampleName =
      checkResult?.eligible?.[0]?.name ||
      mappedRecipients.find((r) => r.name)?.name ||
      fallbackName ||
      'Priya';

    if (!activeBodyText) {
      return `Template "${effectiveTemplate}" -> {{1}} = "${sampleName}"${
        extraParams.filter(Boolean).length ? `, extras = [${extraParams.join(', ')}]` : ''
      }`;
    }

    if (!includeNameParam) return activeBodyText;

    let rendered = activeBodyText;
    if (placeholderInfo.namedParams.length > 0) {
      const firstToken = placeholderInfo.namedParams[0];
      rendered = rendered.replace(new RegExp(`\\{\\{${firstToken}\\}\\}`, 'g'), sampleName);
      extraParams.forEach((val, idx) => {
        const token = placeholderInfo.namedParams[idx + 1];
        if (token) {
          rendered = rendered.replace(new RegExp(`\\{\\{${token}\\}\\}`, 'g'), val || `{{${token}}}`);
        }
      });
      return rendered;
    }

    rendered = rendered.replace(/\{\{1\}\}/g, sampleName);
    extraParams.forEach((val, idx) => {
      const slot = idx + 2;
      rendered = rendered.replace(new RegExp(`\\{\\{${slot}\\}\\}`, 'g'), val || `{{${slot}}}`);
    });
    return rendered;
  }, [
    activeBodyText,
    checkResult,
    mappedRecipients,
    fallbackName,
    effectiveTemplate,
    extraParams,
    includeNameParam,
    placeholderInfo.namedParams,
  ]);

  // Compute recipients to send right now (respecting 24h Safe Quota Cap if enabled)
  const recipientsToSendNow = useMemo(() => {
    if (!checkResult?.eligible) return [];
    if (!respectDailyCap) return checkResult.eligible;
    return checkResult.eligible.slice(0, checkResult.safe_remaining_24h);
  }, [checkResult, respectDailyCap]);

  // 1-Click Single Test Message
  const handleSendTest = async () => {
    if (!testPhone.trim()) {
      setTestResult({ ok: false, msg: 'Enter your WhatsApp mobile number first (e.g. 9876543210).' });
      return;
    }
    setSendingTest(true);
    setTestResult(null);
    try {
      const params = includeNameParam
        ? [testName.trim() || fallbackName || 'Valued Customer', ...extraParams]
        : extraParams;

      const res = await fetch('/api/whatsapp/send', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: testPhone.trim(),
          template_name: effectiveTemplate,
          parameters: params,
          ...(placeholderInfo.namedParams.length === params.length && placeholderInfo.namedParams.length > 0
            ? { body_parameter_names: placeholderInfo.namedParams }
            : {}),
          ...(activeMetaTemplate?.language ? { template_language: activeMetaTemplate.language } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.outcome === 'sent') {
        setTestResult({
          ok: true,
          msg: `Sent "${effectiveTemplate}" to +${data.phone || testPhone.trim()} (Queue #${data.queue_id}). Check WhatsApp!`,
        });
      } else {
        setTestResult({
          ok: false,
          msg: data?.error || `Failed (${data?.outcome || `HTTP ${res.status}`})`,
        });
      }
    } catch (err: any) {
      setTestResult({ ok: false, msg: err?.message || 'Network error sending test message' });
    } finally {
      setSendingTest(false);
    }
  };

  // Validate before opening inline confirmation
  const handleRequestSend = () => {
    setActionError('');
    if (!whatsappEnabled) {
      setActionError(
        `WhatsApp is disabled on this server. Missing Vercel env vars: ${missingEnv.join(', ') || 'WHATSAPP_ENABLED / WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID'}.`
      );
      return;
    }
    if (!checkResult || recipientsToSendNow.length === 0) {
      setActionError('No eligible recipients to send right now. Check the Compliance Audit details on the right.');
      return;
    }
    if (phoneHealth?.quality_rating === 'RED') {
      setActionError(
        'Your WhatsApp Business quality rating is RED. Meta restricts accounts that send bulk promotions during RED quality. Pause marketing until rating returns to GREEN/YELLOW.'
      );
      return;
    }
    if (activeMetaTemplate && activeMetaTemplate.status !== 'APPROVED') {
      setActionError(`Template "${effectiveTemplate}" is ${activeMetaTemplate.status}. Only APPROVED templates can be sent.`);
      return;
    }
    setConfirmOpen(true);
  };

  // Execute Paced Chunked Send
  const executeCampaignSend = async () => {
    if (!checkResult || recipientsToSendNow.length === 0) return;

    const skippedDueToCap = checkResult.eligible.slice(recipientsToSendNow.length);
    setConfirmOpen(false);
    setActionError('');
    setRemainingAfterCap(skippedDueToCap);
    setIsSending(true);
    isSendingRef.current = true;
    setIsPaused(false);
    pauseRef.current = false;
    stopRef.current = false;
    setHaltBanner('');
    setSendLog([]);
    setProgress({ done: 0, total: recipientsToSendNow.length, sent: 0, failed: 0, skipped: 0 });

    let campaignId: number | null = null;
    let totalSent = 0;
    let totalFailed = 0;
    let totalSkipped = 0;
    let processedCount = 0;
    let wasHalted = false;

    try {
      const initRes = await fetch('/api/whatsapp/admin/bulk/send-batch', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'init',
          campaign_name: campaignName.trim() || 'Promo Blast',
          template_name: effectiveTemplate,
          audience_count: checkResult.total_uploaded,
          opt_out_excluded: checkResult.excluded_opt_out.length,
          freq_cap_excluded: checkResult.excluded_cooldown.length,
          idempotency_key: `BULK:${effectiveTemplate}:${Date.now()}`,
        }),
      });
      const initData = await initRes.json();
      if (!initRes.ok || !initData?.campaign_id) {
        throw new Error(initData?.error || 'Could not initialize campaign');
      }
      campaignId = initData.campaign_id;

      for (let i = 0; i < recipientsToSendNow.length; i += CHUNK_SIZE) {
        while (pauseRef.current && !stopRef.current) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((r) => setTimeout(r, 400));
        }
        if (stopRef.current) {
          setHaltBanner('Campaign stopped manually by admin. Remaining numbers can be exported below.');
          wasHalted = true;
          break;
        }

        const chunk = recipientsToSendNow.slice(i, i + CHUNK_SIZE);
        const chunkRes = await fetch('/api/whatsapp/admin/bulk/send-batch', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'send_chunk',
            campaign_id: campaignId,
            template_name: effectiveTemplate,
            fallback_name: fallbackName,
            include_name_param: includeNameParam,
            ...(placeholderInfo.namedParams.length > 0
              ? { body_parameter_names: placeholderInfo.namedParams }
              : {}),
            ...(activeMetaTemplate?.language ? { template_language: activeMetaTemplate.language } : {}),
            extra_parameters: extraParams,
            delay_ms: delayMs,
            recipients: chunk,
          }),
        });
        const chunkData = await chunkRes.json();
        if (!chunkRes.ok) {
          throw new Error(chunkData?.error || `HTTP ${chunkRes.status}`);
        }

        const chunkResults: SendLogEntry[] = chunkData.results || [];
        for (const r of chunkResults) {
          if (r.status === 'sent') totalSent++;
          else if (r.status === 'failed') totalFailed++;
          else totalSkipped++;
        }
        processedCount += chunkResults.length;

        setSendLog((prev) => [...prev, ...chunkResults]);
        setProgress({
          done: processedCount,
          total: recipientsToSendNow.length,
          sent: totalSent,
          failed: totalFailed,
          skipped: totalSkipped,
        });

        if (chunkData.halted) {
          setHaltBanner(chunkData.halt_reason || 'Circuit breaker triggered to protect account quality.');
          wasHalted = true;
          break;
        }
      }

      if (campaignId) {
        await fetch('/api/whatsapp/admin/bulk/send-batch', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'finalize',
            campaign_id: campaignId,
            status: wasHalted ? 'cancelled' : 'sent',
            sent_count: totalSent,
            failed_count: totalFailed,
            opt_out_excluded: checkResult.excluded_opt_out.length,
            freq_cap_excluded: checkResult.excluded_cooldown.length,
          }),
        });
      }

      const processedPhones = new Set(recipientsToSendNow.slice(0, processedCount).map((r) => r.phone));
      const unsent = checkResult.eligible.filter((r) => !processedPhones.has(r.phone));
      setRemainingAfterCap(unsent);
      loadCampaignHistory();
      loadMetaOverview();
    } catch (err: any) {
      setHaltBanner(err?.message || 'Unexpected error during campaign send.');
    } finally {
      setIsSending(false);
      isSendingRef.current = false;
      setIsPaused(false);
    }
  };

  const toggleCampaignRecipients = async (id: number) => {
    if (expandedCampaignId === id) {
      setExpandedCampaignId(null);
      return;
    }
    setExpandedCampaignId(id);
    if (!campaignRecipients[id]) {
      try {
        const res = await fetch(`/api/admin/broadcast/${id}/recipients`, { credentials: 'include' });
        const data = await res.json();
        setCampaignRecipients((prev) => ({ ...prev, [id]: data.recipients || [] }));
      } catch {
        // ignore
      }
    }
  };

  const qualityBadgeColor =
    phoneHealth?.quality_rating === 'GREEN'
      ? { bg: '#dcfce7', text: '#166534' }
      : phoneHealth?.quality_rating === 'YELLOW'
        ? { bg: '#fef9c3', text: '#854d0e' }
        : phoneHealth?.quality_rating === 'RED'
          ? { bg: '#fee2e2', text: '#991b1b' }
          : { bg: '#f1f5f9', text: '#334155' };

  const estMinutes = Math.max(1, Math.ceil((recipientsToSendNow.length * (delayMs + 400)) / 60000));
  const deferredByCapCount = checkResult
    ? Math.max(0, checkResult.eligible.length - recipientsToSendNow.length)
    : 0;

  return (
    <AdminLayoutWrapper pageTitle="WhatsApp Bulk">
      <div className="wrap">
        <div style={{ marginBottom: 14 }}>
          <ModeBanner mode="bulk" />
        </div>

        {!whatsappEnabled && (
          <div className="alert-err" style={{ marginBottom: 14 }}>
            <b>WhatsApp Sending Is Disabled on Server:</b> Set{' '}
            <code>{missingEnv.join(', ') || 'WHATSAPP_ENABLED=true, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN'}</code>{' '}
            in Vercel Environment Variables for the Admin project and redeploy.
          </div>
        )}

        {/* Live WABA Anti-Ban Health Bar */}
        <div className="health-bar">
          <div className="health-item">
            <span className="h-lbl">WhatsApp Number</span>
            <span className="h-val">
              {loadingMeta ? 'Checking…' : phoneHealth?.display_phone_number || 'Configured on Server'}
              {phoneHealth?.verified_name ? ` (${phoneHealth.verified_name})` : ''}
            </span>
          </div>
          <div className="health-item">
            <span className="h-lbl">Meta Quality Rating</span>
            <span
              className="q-pill"
              style={{ background: qualityBadgeColor.bg, color: qualityBadgeColor.text }}
            >
              {phoneHealth?.quality_rating || 'UNKNOWN'}
            </span>
          </div>
          <div className="health-item">
            <span className="h-lbl">24h Tier Limit</span>
            <span className="h-val">{formatTierLabel(phoneHealth?.messaging_limit_tier)}</span>
          </div>
          <div className="health-item">
            <span className="h-lbl">Sent in Last 24h</span>
            <span className="h-val">{sentLast24h} msgs</span>
          </div>
        </div>

        <header className="head">
          <div>
            <h1 className="title">WhatsApp Bulk Promotional Campaigns</h1>
            <p className="sub">
              Upload Excel (<code>.xlsx</code> / <code>.xls</code>) or <code>.csv</code> with Name &amp; Mobile Number.
              Each recipient gets personalized <code>{'{{1}}'} = Name</code> with Meta anti-spam pacing, opt-out blocking, and 24h tier protection.
            </p>
          </div>
          <div className="tabs" role="tablist">
            <button className={`tab ${tab === 'send' ? 'tab-active' : ''}`} onClick={() => setTab('send')}>
              Excel / CSV Sender
            </button>
            <button className={`tab ${tab === 'history' ? 'tab-active' : ''}`} onClick={() => setTab('history')}>
              Campaign History ({campaigns.length})
            </button>
            <button className={`tab ${tab === 'rules' ? 'tab-active' : ''}`} onClick={() => setTab('rules')}>
              Anti-Ban Rules
            </button>
          </div>
        </header>

        {tab === 'send' && (
          <div className="grid">
            {/* LEFT COLUMN: Upload + Template + Guardrails */}
            <div className="col-stack">
              <div className="card">
                <h3 className="card-title">1. Upload Recipients (Excel or CSV)</h3>
                <div className="field">
                  <label className="lbl">Upload Excel (.xlsx, .xls, .ods) or CSV (.csv, .txt)</label>
                  <input
                    type="file"
                    accept=".xlsx,.xls,.ods,.csv,.tsv,.txt,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv"
                    onChange={handleFileUpload}
                    disabled={isSending}
                    className="file-input"
                  />
                  {fileName && (
                    <p className="hint">
                      Loaded <b>{fileName}</b> — <b>{rawRows.length}</b> row(s) found.
                      {phoneCol && (
                        <>
                          {' '}Auto-mapped Phone: <code>{phoneCol}</code>
                          {nameCol ? (
                            <>
                              , Name: <code>{nameCol}</code>
                            </>
                          ) : (
                            ' (using fallback name)'
                          )}
                        </>
                      )}
                    </p>
                  )}
                </div>

                {headers.length > 0 && (
                  <div className="field-row">
                    <div className="field">
                      <label className="lbl">Name Column (maps to {'{{1}}'})</label>
                      <select
                        className="input"
                        value={nameCol}
                        onChange={(e) => {
                          setNameCol(e.target.value);
                          setConfirmOpen(false);
                        }}
                        disabled={isSending}
                      >
                        <option value="">-- Use fallback name only --</option>
                        {headers.map((h) => (
                          <option key={h} value={h}>{h}</option>
                        ))}
                      </select>
                    </div>
                    <div className="field">
                      <label className="lbl">Phone / Mobile Column</label>
                      <select
                        className="input"
                        value={phoneCol}
                        onChange={(e) => {
                          setPhoneCol(e.target.value);
                          setConfirmOpen(false);
                        }}
                        disabled={isSending}
                      >
                        {headers.map((h) => (
                          <option key={h} value={h}>{h}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}

                <div className="field">
                  <label className="lbl">Or Paste List (`Name, Phone` per line)</label>
                  <textarea
                    className="textarea"
                    rows={4}
                    placeholder={'Priya Sharma, 9876543210\nRahul Verma, +919811122233'}
                    value={pasteText}
                    onChange={(e) => handlePaste(e.target.value)}
                    disabled={isSending}
                  />
                </div>

                <div className="field">
                  <label className="lbl">Fallback Name (when a row’s Name cell is blank)</label>
                  <input
                    className="input"
                    value={fallbackName}
                    onChange={(e) => setFallbackName(e.target.value)}
                    disabled={isSending}
                    placeholder="Valued Customer"
                  />
                </div>
              </div>

              <div className="card">
                <h3 className="card-title">2. Choose Approved Promotional Template</h3>
                <div className="field">
                  <label className="lbl">Campaign Label (for History)</label>
                  <input
                    className="input"
                    value={campaignName}
                    onChange={(e) => setCampaignName(e.target.value)}
                    disabled={isSending}
                  />
                </div>

                <div className="field">
                  <label className="lbl">
                    Meta Approved Template ({metaTemplates.length > 0 ? `${metaTemplates.length} synced from Meta` : 'built-in list'})
                  </label>
                  <select
                    className="input"
                    value={selectedTemplate}
                    onChange={(e) => setSelectedTemplate(e.target.value)}
                    disabled={isSending}
                  >
                    {metaTemplates.length > 0 ? (
                      metaTemplates.map((t) => (
                        <option key={`${t.name}-${t.language}`} value={t.name}>
                          {t.name} [{t.category} · {t.language}]
                        </option>
                      ))
                    ) : (
                      FALLBACK_TEMPLATES.map((t) => (
                        <option key={t.name} value={t.name}>{t.label}</option>
                      ))
                    )}
                  </select>
                  <input
                    className="input input-sub"
                    placeholder="Or type any exact approved Meta template name…"
                    value={customTemplate}
                    onChange={(e) => setCustomTemplate(e.target.value)}
                    disabled={isSending}
                  />
                  {metaError && (
                    <p className="hint" style={{ color: '#92400e' }}>
                      Note: {metaError}
                    </p>
                  )}
                  <p className="hint">
                    {includeNameParam ? (
                      <>
                        <code>{placeholderInfo.namedParams[0] ? `{{${placeholderInfo.namedParams[0]}}}` : '{{1}}'}</code> is automatically filled per recipient from your Excel/CSV <b>Name</b> column.
                      </>
                    ) : (
                      <>This template has 0 body variables — no body parameters will be attached.</>
                    )}
                  </p>
                </div>

                {extraSlotCount > 0 && (
                  <div className="field">
                    <label className="lbl">
                      Additional Template Variables ({'{{2}}'}..{`{{${placeholderInfo.count}}}`})
                    </label>
                    {extraParams.map((val, idx) => (
                      <input
                        key={idx}
                        className="input"
                        style={{ marginBottom: 6 }}
                        placeholder={`Value for {{${placeholderInfo.namedParams[idx + 1] || idx + 2}}}`}
                        value={val}
                        onChange={(e) => {
                          const next = [...extraParams];
                          next[idx] = e.target.value;
                          setExtraParams(next);
                        }}
                        disabled={isSending}
                      />
                    ))}
                  </div>
                )}

                <div className="wa-preview">
                  <div className="wa-preview-hdr">WhatsApp Preview (1st recipient)</div>
                  <div className="wa-bubble">{samplePreviewText}</div>
                </div>

                {/* Quick 1-Number Test Sender */}
                <div className="test-box">
                  <div className="test-box-hdr">Quick Test (Verify Delivery to Your Own Phone First)</div>
                  <div className="test-row">
                    <input
                      className="input"
                      placeholder="Your phone (e.g. 9876543210)"
                      value={testPhone}
                      onChange={(e) => setTestPhone(e.target.value)}
                      disabled={sendingTest || isSending}
                    />
                    <input
                      className="input"
                      placeholder="Test Name"
                      value={testName}
                      onChange={(e) => setTestName(e.target.value)}
                      disabled={sendingTest || isSending}
                    />
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={handleSendTest}
                      disabled={sendingTest || isSending || !testPhone.trim()}
                      style={{ whiteSpace: 'nowrap' }}
                    >
                      {sendingTest ? 'Sending…' : 'Send 1 Test'}
                    </button>
                  </div>
                  {testResult && (
                    <div className={testResult.ok ? 'alert-ok' : 'alert-err'} style={{ marginTop: 8 }}>
                      {testResult.ok ? '✅ ' : '❌ '}
                      {testResult.msg}
                    </div>
                  )}
                </div>
              </div>

              <div className="card">
                <h3 className="card-title">3. Anti-Ban &amp; Pacing Controls</h3>
                <div className="field-row">
                  <div className="field">
                    <label className="lbl">Frequency Cooldown</label>
                    <select
                      className="input"
                      value={cooldownDays}
                      onChange={(e) => {
                        setCooldownDays(Number(e.target.value));
                        setConfirmOpen(false);
                      }}
                      disabled={isSending}
                    >
                      <option value={14}>14 days cooldown (Recommended)</option>
                      <option value={7}>7 days cooldown</option>
                      <option value={3}>3 days cooldown</option>
                      <option value={0}>0 days (Still blocks STOP opt-outs)</option>
                    </select>
                  </div>
                  <div className="field">
                    <label className="lbl">Send Pace (Anti-Burst)</label>
                    <select
                      className="input"
                      value={delayMs}
                      onChange={(e) => setDelayMs(Number(e.target.value))}
                      disabled={isSending}
                    >
                      <option value={2200}>Safe Anti-Ban (~2.5s / msg ≈ 22/min)</option>
                      <option value={3500}>Ultra-Safe (~3.8s / msg ≈ 15/min)</option>
                      <option value={1500}>Moderate (~1.8s / msg ≈ 32/min)</option>
                    </select>
                  </div>
                </div>

                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={respectDailyCap}
                    onChange={(e) => setRespectDailyCap(e.target.checked)}
                    disabled={isSending}
                  />
                  <span>
                    <b>Auto-cap to 80% of 24h Meta Tier Limit</b> (keeps 20% headroom for real customer orders &amp; exports remaining rows for tomorrow)
                  </span>
                </label>

                {checkError && <div className="alert-err">{checkError}</div>}
                {actionError && <div className="alert-err">{actionError}</div>}

                {/* Actionable explanation whenever 0 recipients can send right now */}
                {checkResult && !checking && recipientsToSendNow.length === 0 && (
                  <div className="alert-warn">
                    <b>Cannot send yet (0 eligible right now):</b>{' '}
                    {checkResult.eligible.length === 0 && checkResult.excluded_cooldown.length > 0 ? (
                      <>
                        All valid numbers ({checkResult.excluded_cooldown.length}) already received a manual/promo message in the last{' '}
                        <b>{cooldownDays} days</b>.
                        <div style={{ marginTop: 8 }}>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => setCooldownDays(0)}
                          >
                            Switch Cooldown to 0 days &amp; Re-check
                          </button>
                        </div>
                      </>
                    ) : checkResult.eligible.length === 0 && checkResult.invalid.length > 0 ? (
                      <>
                        {checkResult.invalid.length} row(s) had invalid phone numbers. Verify your <b>Phone / Mobile Column</b>{' '}
                        dropdown above or inspect the <b>Invalid / Dup</b> tab on the right.
                      </>
                    ) : checkResult.eligible.length > 0 && checkResult.safe_remaining_24h === 0 && respectDailyCap ? (
                      <>
                        Your safe 24h cap ({checkResult.safe_daily_cap} msgs) is already used ({checkResult.sent_last_24h} sent in last 24h).
                        Wait until tomorrow or uncheck Auto-cap if your Meta tier has upgraded.
                      </>
                    ) : (
                      <>All uploaded numbers were excluded (opt-out or duplicate). Inspect the tabs on the right.</>
                    )}
                  </div>
                )}

                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 12 }}>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => runComplianceCheck()}
                    disabled={checking || isSending || mappedRecipients.length === 0}
                  >
                    {checking ? 'Checking Opt-Outs & Quotas…' : `Re-run Check (${mappedRecipients.length} rows)`}
                  </button>

                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleRequestSend}
                    disabled={checking || isSending || !checkResult || recipientsToSendNow.length === 0}
                  >
                    {isSending
                      ? `Sending ${progress.done} / ${progress.total}…`
                      : `Send Paced Campaign (${recipientsToSendNow.length})`}
                  </button>
                </div>

                {/* Inline Confirmation Panel (replaces window.confirm so popup blockers never swallow clicks) */}
                {confirmOpen && checkResult && !isSending && (
                  <div className="confirm-panel">
                    <div className="confirm-title">Confirm WhatsApp Bulk Campaign</div>
                    <ul className="confirm-list">
                      <li>Template: <code>{effectiveTemplate}</code></li>
                      <li>Recipients to send now: <b>{recipientsToSendNow.length}</b></li>
                      <li>Excluded Opt-Outs (STOP): <b>{checkResult.excluded_opt_out.length}</b></li>
                      <li>Excluded Cooldown ({cooldownDays}d): <b>{checkResult.excluded_cooldown.length}</b></li>
                      {deferredByCapCount > 0 && (
                        <li>Deferred for tomorrow (24h cap): <b>{deferredByCapCount}</b></li>
                      )}
                      <li>Estimated paced duration: <b>~{estMinutes} min</b> (keep this tab open)</li>
                    </ul>
                    <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={executeCampaignSend}
                      >
                        ✅ Confirm &amp; Start Sending ({recipientsToSendNow.length})
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={() => setConfirmOpen(false)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* RIGHT COLUMN: Audit Breakdown + Preview Table + Live Progress */}
            <div className="col-stack">
              <div className="card">
                <h3 className="card-title">Compliance Audit &amp; Preview</h3>
                {checking ? (
                  <div className="empty-box">
                    <p><b>Checking {mappedRecipients.length} rows…</b></p>
                    <p className="hint">Normalizing mobile numbers and verifying opt-outs, cooldowns, and 24h Meta quota.</p>
                  </div>
                ) : !checkResult ? (
                  <div className="empty-box">
                    {rawRows.length > 0 ? (
                      <>
                        <p><b>{rawRows.length}</b> rows parsed from {fileName || 'pasted text'}.</p>
                        <p className="hint">Click <b>Re-run Check</b> to audit numbers before sending.</p>
                      </>
                    ) : (
                      <p className="hint">Upload your Excel/CSV file or paste numbers on the left to automatically preview &amp; audit recipients.</p>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="stat-grid">
                      <button
                        type="button"
                        className={`stat-box stat-green ${auditTab === 'eligible' ? 'stat-selected' : ''}`}
                        onClick={() => setAuditTab('eligible')}
                      >
                        <span className="s-num">{checkResult.eligible.length}</span>
                        <span className="s-lbl">Eligible</span>
                      </button>
                      <button
                        type="button"
                        className={`stat-box stat-amber ${auditTab === 'cooldown' ? 'stat-selected' : ''}`}
                        onClick={() => setAuditTab('cooldown')}
                      >
                        <span className="s-num">{checkResult.excluded_cooldown.length}</span>
                        <span className="s-lbl">Cooldown ({cooldownDays}d)</span>
                      </button>
                      <button
                        type="button"
                        className={`stat-box stat-red ${auditTab === 'opt_out' ? 'stat-selected' : ''}`}
                        onClick={() => setAuditTab('opt_out')}
                      >
                        <span className="s-num">{checkResult.excluded_opt_out.length}</span>
                        <span className="s-lbl">Opted Out</span>
                      </button>
                      <button
                        type="button"
                        className={`stat-box stat-slate ${auditTab === 'invalid' ? 'stat-selected' : ''}`}
                        onClick={() => setAuditTab('invalid')}
                      >
                        <span className="s-num">{checkResult.excluded_duplicate.length + checkResult.invalid.length}</span>
                        <span className="s-lbl">Invalid / Dup</span>
                      </button>
                    </div>

                    {checkResult.eligible.length > checkResult.safe_remaining_24h && (
                      <div className="alert-warn">
                        <b>24h Tier Headroom Notice:</b> You uploaded <b>{checkResult.eligible.length}</b> eligible people,
                        while your safe 24h promotional headroom is <b>{checkResult.safe_remaining_24h}</b> (Tier: {formatTierLabel(phoneHealth?.messaging_limit_tier)}, already sent {checkResult.sent_last_24h} today).
                        {respectDailyCap ? ` Only the first ${recipientsToSendNow.length} will send today, and the rest can be exported as CSV for tomorrow.` : ''}
                      </div>
                    )}

                    <div className="table-scroll">
                      {auditTab === 'eligible' && (
                        <>
                          <table className="mini-table">
                            <thead>
                              <tr>
                                <th>#</th>
                                <th>Customer Name ({'{{1}}'})</th>
                                <th>WhatsApp Phone</th>
                              </tr>
                            </thead>
                            <tbody>
                              {recipientsToSendNow.length === 0 ? (
                                <tr>
                                  <td colSpan={3} className="hint" style={{ padding: 14, textAlign: 'center' }}>
                                    No eligible recipients queued. Click Cooldown or Invalid / Dup above to see why.
                                  </td>
                                </tr>
                              ) : (
                                recipientsToSendNow.slice(0, 50).map((r, i) => (
                                  <tr key={r.phone}>
                                    <td>{i + 1}</td>
                                    <td>{r.name}</td>
                                    <td><code>+{r.phone}</code></td>
                                  </tr>
                                ))
                              )}
                            </tbody>
                          </table>
                          {recipientsToSendNow.length > 50 && (
                            <p className="hint" style={{ padding: '6px 8px' }}>
                              Showing first 50 of {recipientsToSendNow.length} queued recipients…
                            </p>
                          )}
                        </>
                      )}

                      {auditTab === 'cooldown' && (
                        <table className="mini-table">
                          <thead>
                            <tr>
                              <th>Name</th>
                              <th>Phone</th>
                              <th>Last Messaged</th>
                            </tr>
                          </thead>
                          <tbody>
                            {checkResult.excluded_cooldown.length === 0 ? (
                              <tr>
                                <td colSpan={3} className="hint" style={{ padding: 14, textAlign: 'center' }}>
                                  No numbers excluded by cooldown.
                                </td>
                              </tr>
                            ) : (
                              checkResult.excluded_cooldown.slice(0, 100).map((r) => (
                                <tr key={r.phone}>
                                  <td>{r.name}</td>
                                  <td><code>+{r.phone}</code></td>
                                  <td>{new Date(r.last_sent_at).toLocaleString('en-IN')}</td>
                                </tr>
                              ))
                            )}
                          </tbody>
                        </table>
                      )}

                      {auditTab === 'opt_out' && (
                        <table className="mini-table">
                          <thead>
                            <tr>
                              <th>Name</th>
                              <th>Phone</th>
                              <th>Reason</th>
                            </tr>
                          </thead>
                          <tbody>
                            {checkResult.excluded_opt_out.length === 0 ? (
                              <tr>
                                <td colSpan={3} className="hint" style={{ padding: 14, textAlign: 'center' }}>
                                  No opted-out numbers found.
                                </td>
                              </tr>
                            ) : (
                              checkResult.excluded_opt_out.slice(0, 100).map((r) => (
                                <tr key={r.phone}>
                                  <td>{r.name}</td>
                                  <td><code>+{r.phone}</code></td>
                                  <td>Replied STOP (Opted out)</td>
                                </tr>
                              ))
                            )}
                          </tbody>
                        </table>
                      )}

                      {auditTab === 'invalid' && (
                        <table className="mini-table">
                          <thead>
                            <tr>
                              <th>Raw Phone</th>
                              <th>Name</th>
                              <th>Reason</th>
                            </tr>
                          </thead>
                          <tbody>
                            {checkResult.invalid.length === 0 && checkResult.excluded_duplicate.length === 0 ? (
                              <tr>
                                <td colSpan={3} className="hint" style={{ padding: 14, textAlign: 'center' }}>
                                  No invalid or duplicate rows.
                                </td>
                              </tr>
                            ) : (
                              <>
                                {checkResult.invalid.slice(0, 80).map((r, idx) => (
                                  <tr key={`inv-${idx}`}>
                                    <td><code>{r.rawPhone}</code></td>
                                    <td>{r.name}</td>
                                    <td style={{ color: '#991b1b' }}>{r.reason}</td>
                                  </tr>
                                ))}
                                {checkResult.excluded_duplicate.slice(0, 40).map((r, idx) => (
                                  <tr key={`dup-${idx}`}>
                                    <td><code>+{r.phone}</code></td>
                                    <td>{r.name}</td>
                                    <td>Duplicate row in uploaded file</td>
                                  </tr>
                                ))}
                              </>
                            )}
                          </tbody>
                        </table>
                      )}
                    </div>
                  </>
                )}
              </div>

              {(isSending || sendLog.length > 0 || haltBanner) && (
                <div className="card">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                    <h3 className="card-title" style={{ margin: 0 }}>Live Delivery Monitor</h3>
                    {isSending && (
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => {
                            const next = !isPaused;
                            pauseRef.current = next;
                            setIsPaused(next);
                          }}
                        >
                          {isPaused ? '▶ Resume' : '⏸ Pause'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={() => {
                            stopRef.current = true;
                            pauseRef.current = false;
                          }}
                        >
                          ⏹ Stop
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="progress-bar">
                    <div
                      className="progress-fill"
                      style={{ width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%` }}
                    />
                  </div>
                  <div className="result-head" style={{ marginTop: 10 }}>
                    <span className="chip chip-ok">{progress.sent} sent</span>
                    <span className="chip chip-err">{progress.failed} failed</span>
                    <span className="chip">{progress.skipped} skipped</span>
                    <span className="chip">{progress.done} / {progress.total}</span>
                  </div>

                  {haltBanner && <div className="alert-warn">{haltBanner}</div>}

                  {!isSending && remainingAfterCap.length > 0 && (
                    <div style={{ margin: '10px 0' }}>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() =>
                          downloadCsv(
                            `remaining_leads_${new Date().toISOString().slice(0, 10)}.csv`,
                            remainingAfterCap.map((r) => ({ name: r.name, phone: r.phone }))
                          )
                        }
                      >
                        ⬇ Download {remainingAfterCap.length} Unsent Leads CSV (for Tomorrow)
                      </button>
                    </div>
                  )}

                  {sendLog.length > 0 && (
                    <ul className="log">
                      {sendLog.slice().reverse().slice(0, 100).map((entry, idx) => (
                        <li key={idx} className={entry.status === 'sent' ? 'log-ok' : 'log-err'}>
                          <b>{entry.name}</b> (<code>+{entry.phone}</code>) — {entry.status}
                          {entry.error ? `: ${entry.error}` : ''}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {tab === 'history' && (
          <div className="card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <h3 className="card-title" style={{ margin: 0 }}>Persisted Campaigns</h3>
              <button type="button" className="btn btn-ghost btn-sm" onClick={loadCampaignHistory} disabled={loadingHistory}>
                {loadingHistory ? 'Refreshing…' : '↻ Refresh'}
              </button>
            </div>
            {campaigns.length === 0 ? (
              <p className="hint">No persisted campaigns yet. Run your first Excel/CSV campaign from the Sender tab.</p>
            ) : (
              <div className="history-list">
                {campaigns.map((c) => (
                  <div key={c.id} className="history-item">
                    <div
                      className="history-summary"
                      onClick={() => toggleCampaignRecipients(c.id)}
                    >
                      <span className="hi-time">{new Date(c.created_at).toLocaleString('en-IN')}</span>
                      <span className="hi-name">{c.name}</span>
                      <span className="hi-template"><code>{c.template_name}</code></span>
                      <span className="chip chip-ok">{c.sent_count} sent</span>
                      <span className="chip chip-err">{c.failed_count} failed</span>
                      <span className="chip">{c.opt_out_excluded} opt-out</span>
                      <span className="chip">{c.freq_cap_excluded} cooldown</span>
                      <span className="chip">{c.status}</span>
                    </div>
                    {expandedCampaignId === c.id && (
                      <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid #e2e8f0' }}>
                        {!campaignRecipients[c.id] ? (
                          <p className="hint">Loading recipients…</p>
                        ) : campaignRecipients[c.id].length === 0 ? (
                          <p className="hint">No recipient logs recorded.</p>
                        ) : (
                          <ul className="log">
                            {campaignRecipients[c.id].map((rec) => (
                              <li key={rec.id} className={rec.send_status === 'sent' ? 'log-ok' : 'log-err'}>
                                {rec.customer_name ? <b>{rec.customer_name} </b> : null}
                                <code>+{rec.customer_phone}</code> — {rec.send_status}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === 'rules' && (
          <div className="card">
            <h3 className="card-title">Meta WhatsApp Anti-Ban Protections Built Into This Tool</h3>
            <ul className="rules-list">
              <li>
                <b>1. Pre-Approved Marketing Templates Only:</b> Every promotional blast requires an APPROVED Meta template (e.g., <code>Hey {'{{1}}'}, ...</code>) with mandatory <code>Reply STOP to opt out</code> wording in the footer/body.
              </li>
              <li>
                <b>2. Strict Opt-Out Enforcement:</b> Anyone who replied <code>STOP</code> (<code>marketing_opt_out = true</code> in <code>users</code> or <code>historical_leads</code>) is blocked both before preview and again server-side right before sending.
              </li>
              <li>
                <b>3. Frequency Cooldown &amp; No #131049 Retry Loops:</b> By default skips anyone messaged within the last 14 days. If Meta returns <code>#131049</code> (per-user ecosystem cap), our queue marks it permanent instead of hammering retries (Meta requires waiting &ge; 24 hours).
              </li>
              <li>
                <b>4. Human-Paced Jitter (~20–25 msgs/min):</b> Messages send in small chunks with randomized ~2.2s–3.0s delays between recipients instead of blasting 100s at once, preventing Portfolio Pacing drops (<code>#135000</code>) and burst flags.
              </li>
              <li>
                <b>5. 24-Hour Tier Headroom &amp; Automatic Circuit Breaker:</b> Reserves 20% of your live Meta daily tier for transactional order updates, blocks sending when quality hits <code>RED</code>, and auto-halts immediately if Meta signals spam throttling (<code>#131048</code> / <code>#131031</code>).
              </li>
              <li>
                <b>6. US (+1) Guard:</b> Automatically skips US <code>+1</code> numbers for marketing templates since Meta blocks promotional templates in the US market.
              </li>
            </ul>
          </div>
        )}

        <style jsx>{`
          .wrap { max-width: 1240px; margin: 0 auto; padding-bottom: 120px; }
          .health-bar {
            display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
            gap: 10px; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px;
            padding: 12px 16px; margin-bottom: 16px;
          }
          .health-item { display: flex; flex-direction: column; gap: 3px; }
          .h-lbl { font-size: 11px; color: #64748b; font-weight: 600; text-transform: uppercase; letter-spacing: 0.4px; }
          .h-val { font-size: 13.5px; font-weight: 700; color: #0f172a; }
          .q-pill {
            display: inline-block; width: fit-content; font-size: 11.5px; font-weight: 800;
            padding: 2px 10px; border-radius: 999px;
          }

          .head {
            display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end;
            gap: 16px; margin-bottom: 18px;
          }
          .title { font-size: 22px; font-weight: 700; margin: 0 0 4px; color: #0f172a; }
          .sub { margin: 0; color: #64748b; font-size: 13px; max-width: 680px; line-height: 1.5; }
          .sub code { background: #f1f5f9; padding: 1px 5px; border-radius: 4px; font-size: 12px; }

          .tabs { display: inline-flex; background: #f1f5f9; border-radius: 10px; padding: 4px; }
          .tab {
            border: 0; background: transparent; padding: 8px 14px; border-radius: 8px;
            font-size: 13px; font-weight: 600; color: #64748b; cursor: pointer;
          }
          .tab-active { background: #fff; color: #0f172a; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }

          .grid { display: grid; grid-template-columns: 1fr; gap: 16px; align-items: start; }
          @media (min-width: 960px) { .grid { grid-template-columns: 1.15fr 0.85fr; } }
          .col-stack { display: flex; flex-direction: column; gap: 16px; }

          .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 18px 20px; }
          .card-title { margin: 0 0 12px; font-size: 14.5px; font-weight: 700; color: #0f172a; }

          .field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 12px; }
          .field-row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
          .lbl { font-size: 12px; font-weight: 600; color: #334155; }
          .input, .textarea, .file-input {
            border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px 11px;
            font-size: 13px; background: #fff; color: #0f172a; width: 100%;
          }
          .input:focus, .textarea:focus {
            outline: none; border-color: #10b981; box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.14);
          }
          .input-sub { margin-top: 6px; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; }
          .textarea { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; }
          .file-input { background: #f8fafc; cursor: pointer; }
          .hint { margin: 4px 0 0; font-size: 12px; color: #64748b; }
          .hint code { background: #f1f5f9; padding: 1px 5px; border-radius: 3px; font-size: 11.5px; }

          .wa-preview {
            background: #efeae2; border-radius: 10px; padding: 12px; border: 1px solid #e2e8f0;
          }
          .wa-preview-hdr { font-size: 11px; font-weight: 700; color: #075e54; margin-bottom: 6px; text-transform: uppercase; }
          .wa-bubble {
            background: #fff; border-radius: 0 10px 10px 10px; padding: 10px 12px;
            font-size: 13px; line-height: 1.45; white-space: pre-wrap; color: #111827;
            box-shadow: 0 1px 2px rgba(0,0,0,0.08);
          }

          .test-box {
            margin-top: 12px; padding: 12px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px;
          }
          .test-box-hdr { font-size: 11.5px; font-weight: 700; color: #334155; margin-bottom: 8px; }
          .test-row { display: grid; grid-template-columns: 1.2fr 1fr auto; gap: 8px; align-items: center; }

          .check-row {
            display: flex; align-items: flex-start; gap: 8px; font-size: 12.5px; color: #334155;
            background: #f8fafc; padding: 10px 12px; border-radius: 8px; border: 1px solid #e2e8f0; cursor: pointer;
          }
          .check-row input { margin-top: 3px; }

          .confirm-panel {
            margin-top: 12px; padding: 14px; background: #f0fdf4; border: 1.5px solid #10b981;
            border-radius: 10px;
          }
          .confirm-title { font-size: 13.5px; font-weight: 700; color: #065f46; margin-bottom: 6px; }
          .confirm-list { margin: 0; padding-left: 18px; font-size: 12.5px; color: #1e293b; line-height: 1.6; }

          .btn {
            border: 0; border-radius: 8px; font-size: 13px; font-weight: 600;
            padding: 10px 16px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;
          }
          .btn:disabled { opacity: 0.55; cursor: not-allowed; }
          .btn-sm { padding: 6px 11px; font-size: 12px; }
          .btn-primary {
            background: linear-gradient(135deg, #10b981, #059669); color: #fff;
            box-shadow: 0 4px 10px rgba(16, 185, 129, 0.28);
          }
          .btn-ghost { background: #fff; color: #0f172a; border: 1px solid #cbd5e1; }
          .btn-ghost:not(:disabled):hover { background: #f8fafc; }
          .btn-danger { background: #dc2626; color: #fff; }

          .alert-err {
            margin-top: 10px; background: #fef2f2; border: 1px solid #fecaca; color: #991b1b;
            padding: 9px 12px; border-radius: 8px; font-size: 12.5px; line-height: 1.45;
          }
          .alert-ok {
            margin-top: 10px; background: #ecfdf5; border: 1px solid #a7f3d0; color: #065f46;
            padding: 9px 12px; border-radius: 8px; font-size: 12.5px; line-height: 1.45;
          }
          .alert-warn {
            margin: 10px 0; background: #fffbeb; border: 1px solid #fde68a; color: #92400e;
            padding: 9px 12px; border-radius: 8px; font-size: 12.5px; line-height: 1.45;
          }

          .empty-box { padding: 20px; text-align: center; background: #f8fafc; border-radius: 8px; border: 1px dashed #cbd5e1; }
          .stat-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 12px; }
          .stat-box {
            border: 2px solid transparent; border-radius: 8px; padding: 10px 8px; text-align: center;
            display: flex; flex-direction: column; cursor: pointer; transition: border-color 0.15s;
          }
          .stat-selected { border-color: #0f172a; }
          .s-num { font-size: 18px; font-weight: 800; }
          .s-lbl { font-size: 11px; font-weight: 600; }
          .stat-green { background: #dcfce7; color: #166534; }
          .stat-red { background: #fee2e2; color: #991b1b; }
          .stat-amber { background: #fef3c7; color: #92400e; }
          .stat-slate { background: #f1f5f9; color: #334155; }

          .table-scroll { max-height: 310px; overflow: auto; border: 1px solid #e2e8f0; border-radius: 8px; }
          .mini-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
          .mini-table th, .mini-table td { padding: 7px 10px; text-align: left; border-bottom: 1px solid #f1f5f9; }
          .mini-table th { background: #f8fafc; position: sticky; top: 0; font-size: 11.5px; color: #475569; }

          .progress-bar { height: 9px; background: #e5e7eb; border-radius: 999px; overflow: hidden; }
          .progress-fill { height: 100%; background: linear-gradient(90deg, #10b981, #059669); transition: width 0.25s; }
          .result-head { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 6px; }
          .chip { font-size: 11px; padding: 3px 9px; border-radius: 999px; background: #f1f5f9; color: #334155; font-weight: 600; }
          .chip-ok { background: #dcfce7; color: #166534; }
          .chip-err { background: #fee2e2; color: #991b1b; }

          .log { max-height: 260px; overflow: auto; padding-left: 18px; margin: 8px 0 0; font-size: 12px; }
          .log li { padding: 3px 0; }
          .log-ok { color: #065f46; }
          .log-err { color: #991b1b; }

          .history-list { display: flex; flex-direction: column; gap: 8px; }
          .history-item { border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 14px; background: #f8fafc; }
          .history-summary { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; cursor: pointer; font-size: 12.5px; }
          .hi-time { color: #64748b; min-width: 145px; }
          .hi-name { font-weight: 700; color: #0f172a; }
          .hi-template { flex: 1; }

          .rules-list { padding-left: 18px; margin: 0; display: flex; flex-direction: column; gap: 10px; font-size: 13.5px; color: #334155; line-height: 1.55; }
          .rules-list code { background: #f1f5f9; padding: 1px 5px; border-radius: 4px; font-size: 12px; }
        `}</style>
      </div>
    </AdminLayoutWrapper>
  );
}
