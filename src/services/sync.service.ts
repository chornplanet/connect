import {
  ApiError,
  currentVersionFromDetails,
  isApiError,
  isUniqueConstraintError,
} from "../lib/errors";
import { nowIso } from "../lib/http";
import type { PersonPatch, SyncChange, SyncRequest } from "../schemas/people.schema";
import type {
  SyncAction,
  SyncResponse,
  SyncResult,
  SyncStatus,
} from "../types/people";
import {
  createPerson,
  deletePerson,
  getChanges,
  getPersonRow,
  updatePerson,
  type MutationOutcome,
} from "./people.service";

interface SyncOperationRow {
  operation_id: string;
  people_id: string | null;
  action: string;
  status: string;
  version: number | null;
  change_id: number | null;
  error_code: string | null;
  created_at: string;
}

async function getSyncOperation(
  db: D1Database,
  operationId: string,
): Promise<SyncOperationRow | null> {
  const row = await db
    .prepare("SELECT * FROM sync_operations WHERE operation_id = ?")
    .bind(operationId)
    .first<SyncOperationRow>();
  return row ?? null;
}

function messageForErrorCode(code: string | null): string | undefined {
  if (code === null) return undefined;
  const messages: Record<string, string> = {
    VERSION_CONFLICT: "The record version does not match the current version.",
    DUPLICATE_PEOPLE_ID: "people_id already exists.",
    DUPLICATE_GENDERCIDE: "gendercide already exists.",
    DUPLICATE_NAME: "An active person with this full name already exists.",
    PRECONDITION_REQUIRED: "A record version is required for this operation.",
    NOT_FOUND: "Person not found.",
  };
  return messages[code];
}

function toSyncResult(row: SyncOperationRow, replayed: boolean): SyncResult {
  const result: SyncResult = {
    operation_id: row.operation_id,
    action: row.action as SyncAction,
    status: row.status as SyncStatus,
    people_id: row.people_id ?? null,
    version: row.version === null ? null : Number(row.version),
    change_id: row.change_id === null ? null : Number(row.change_id),
    replayed,
  };
  if (row.error_code) result.error_code = row.error_code;
  const message = messageForErrorCode(row.error_code);
  if (message) result.message = message;
  return result;
}

function appliedResult(change: SyncChange, outcome: MutationOutcome): SyncResult {
  return {
    operation_id: change.operation_id,
    action: change.action,
    status: "applied",
    people_id: outcome.record.person.people_id,
    version: outcome.record.meta.version,
    change_id: outcome.changeId,
    replayed: false,
  };
}

function syncStatusForError(error: ApiError): SyncStatus {
  if (error.code === "NOT_FOUND") return "not_found";
  if (
    error.code === "VERSION_CONFLICT" ||
    error.code === "DUPLICATE_PEOPLE_ID" ||
    error.code === "DUPLICATE_GENDERCIDE" ||
    error.code === "DUPLICATE_NAME" ||
    error.code === "DUPLICATE_OPERATION"
  ) {
    return "conflict";
  }
  return "validation_error";
}

async function recordSyncOutcome(
  db: D1Database,
  change: SyncChange,
  status: SyncStatus,
  version: number | null,
  errorCode: string,
): Promise<SyncResult> {
  const peopleId = change.action === "delete" ? change.people_id : (change.person.people_id ?? null);
  const insertion = await db
    .prepare(
      `INSERT OR IGNORE INTO sync_operations (
        operation_id, people_id, action, status, version, change_id, error_code, created_at
      ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
    )
    .bind(change.operation_id, peopleId, change.action, status, version, errorCode, nowIso())
    .run();
  const stored = await getSyncOperation(db, change.operation_id);
  if (!stored) throw new Error("Sync outcome could not be read back.");
  return toSyncResult(stored, insertion.meta.changes === 0);
}

function patchFromSyncPerson(change: Extract<SyncChange, { action: "upsert" }>): PersonPatch {
  const person = change.person;
  return {
    age: person.age === undefined ? null : person.age,
    is_web: person.is_web,
    is_warrior: person.is_warrior,
    is_multiverse: person.is_multiverse,
    role: person.role,
    is_style: person.is_style,
    is_drama: person.is_drama,
    th_info: {
      nickname: person.th_info.nickname,
      firstname: person.th_info.firstname,
      gender: person.th_info.gender,
      mean: person.th_info.mean,
      personality: person.th_info.personality ?? null,
      motivation: person.th_info.motivation ?? null,
    },
    en_info: {
      nickname: person.en_info.nickname,
      firstname: person.en_info.firstname,
      gender: person.en_info.gender,
      mean: person.en_info.mean,
      personality: person.en_info.personality ?? null,
      motivation: person.en_info.motivation ?? null,
    },
  };
}

async function applyUpsert(
  db: D1Database,
  change: Extract<SyncChange, { action: "upsert" }>,
): Promise<MutationOutcome> {
  const peopleId = change.person.people_id;
  if (!peopleId) {
    if (change.version !== undefined) {
      throw new ApiError(
        400,
        "VALIDATION_ERROR",
        "version is not allowed when creating a person without people_id.",
      );
    }
    return createPerson(db, change.person, {
      source: "sync",
      operationId: change.operation_id,
    });
  }

  const existing = await getPersonRow(db, peopleId, true);
  if (!existing) {
    if (change.version !== undefined) {
      throw new ApiError(
        400,
        "VALIDATION_ERROR",
        "version is not allowed when creating a new person.",
      );
    }
    return createPerson(db, change.person, {
      source: "sync",
      operationId: change.operation_id,
    });
  }

  if (existing.deleted_at) {
    throw new ApiError(404, "NOT_FOUND", "Deleted people cannot be restored through sync.");
  }
  if (change.version === undefined) {
    throw new ApiError(428, "PRECONDITION_REQUIRED", "A record version is required for updates.");
  }
  if (change.person.gendercide && change.person.gendercide !== existing.gendercide) {
    throw new ApiError(400, "VALIDATION_ERROR", "gendercide is immutable.");
  }

  return updatePerson(db, peopleId, patchFromSyncPerson(change), change.version, {
    source: "sync",
    operationId: change.operation_id,
  });
}

export async function processSync(db: D1Database, request: SyncRequest): Promise<SyncResponse> {
  const results: SyncResult[] = [];

  for (const change of request.changes) {
    const existingOperation = await getSyncOperation(db, change.operation_id);
    if (existingOperation) {
      results.push(toSyncResult(existingOperation, true));
      continue;
    }

    try {
      const outcome =
        change.action === "upsert"
          ? await applyUpsert(db, change)
          : await deletePerson(db, change.people_id, change.version, {
              source: "sync",
              operationId: change.operation_id,
            });
      results.push(appliedResult(change, outcome));
    } catch (error) {
      if (!isApiError(error)) {
        if (isUniqueConstraintError(error)) {
          const stored = await getSyncOperation(db, change.operation_id);
          if (stored) {
            results.push(toSyncResult(stored, true));
            continue;
          }
        }
        throw error;
      }
      if (error.status >= 500) throw error;

      const status = syncStatusForError(error);
      results.push(await recordSyncOutcome(
        db,
        change,
        status,
        currentVersionFromDetails(error.details),
        error.code,
      ));
    }
  }

  const changes = await getChanges(db, request.cursor, request.limit);
  return {
    results,
    changes: changes.data,
    cursor: changes.cursor,
  };
}
