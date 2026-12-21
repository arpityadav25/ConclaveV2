export interface TagInput {
  id: string;
  name: string;
  category: string;
  mission: string;
  focus_areas: string[];
  challenges: string[];
  out_of_scope: string[];
  output_format: string;
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function slugifyTagId(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function validateStringField(
  obj: Record<string, unknown>,
  field: keyof TagInput,
  errors: string[]
): string {
  const val = obj[field];
  if (typeof val !== 'string' || val.trim().length === 0) {
    errors.push(`"${field}" must be a non-empty string.`);
    return '';
  }
  return val.trim();
}

function validateStringArrayField(
  obj: Record<string, unknown>,
  field: keyof TagInput,
  errors: string[]
): string[] {
  const val = obj[field];
  if (!Array.isArray(val) || val.length === 0) {
    errors.push(`"${field}" must be a non-empty array of strings.`);
    return [];
  }
  const cleaned: string[] = [];
  for (let i = 0; i < val.length; i += 1) {
    const item = val[i];
    if (typeof item !== 'string' || item.trim().length === 0) {
      errors.push(`"${field}[${i}]" must be a non-empty string.`);
    } else {
      cleaned.push(item.trim());
    }
  }
  return cleaned;
}

export function validateTagObject(
  raw: unknown
): { ok: true; tag: TagInput } | { ok: false; errors: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Tag entry must be a JSON object.'] };
  }

  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

  const id = validateStringField(obj, 'id', errors);
  if (id && !SLUG_RE.test(id)) {
    errors.push('"id" must be a lowercase slug (letters, digits, and hyphens only).');
  }

  const name = validateStringField(obj, 'name', errors);
  const category = validateStringField(obj, 'category', errors);
  const mission = validateStringField(obj, 'mission', errors);
  const focus_areas = validateStringArrayField(obj, 'focus_areas', errors);
  const challenges = validateStringArrayField(obj, 'challenges', errors);
  const out_of_scope = validateStringArrayField(obj, 'out_of_scope', errors);
  const output_format = validateStringField(obj, 'output_format', errors);

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    tag: {
      id,
      name,
      category,
      mission,
      focus_areas,
      challenges,
      out_of_scope,
      output_format,
    },
  };
}

export function parseTagImportJson(
  fileName: string,
  rawText: string
): { tags: TagInput[]; errors: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { tags: [], errors: [`${fileName}: Invalid JSON syntax.`] };
  }

  const items = Array.isArray(parsed) ? parsed : [parsed];
  if (items.length === 0) {
    return { tags: [], errors: [`${fileName}: JSON array is empty.`] };
  }

  const tags: TagInput[] = [];
  const errors: string[] = [];

  items.forEach((item, idx) => {
    const label = Array.isArray(parsed) ? `${fileName} [item ${idx + 1}]` : fileName;
    const result = validateTagObject(item);
    if (result.ok) {
      tags.push(result.tag);
    } else {
      errors.push(`${label}: ${result.errors.join(' ')}`);
    }
  });

  return { tags, errors };
}
