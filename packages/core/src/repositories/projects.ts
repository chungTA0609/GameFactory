import { randomUUID } from "node:crypto";
import type { ReviewGateMode } from "@game-factory/contracts";
import { RepositoryError } from "./errors.js";
import type {
  CreateFeatureInput,
  CreateProjectInput,
  FeatureRecord,
  FeatureStatus,
  ProjectRecord,
  SqlExecutor,
  TransactionalDatabase
} from "./types.js";

interface ProjectRow {
  readonly id: string;
  readonly project_key: string;
  readonly name: string;
  readonly repo_root: string;
  readonly unity_project_path: string;
  readonly unity_editor_version: string | null;
  readonly default_review_gate_mode: ReviewGateMode;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface FeatureRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_id: string;
  readonly title: string;
  readonly review_gate_mode: ReviewGateMode;
  readonly git_branch: string;
  readonly status: FeatureStatus;
  readonly active_spec_revision_id?: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function mapProjectRow(row: ProjectRow): ProjectRecord {
  return {
    id: row.id,
    projectKey: row.project_key,
    name: row.name,
    repoRoot: row.repo_root,
    unityProjectPath: row.unity_project_path,
    unityEditorVersion: row.unity_editor_version,
    defaultReviewGateMode: row.default_review_gate_mode,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at)
  };
}

function mapFeatureRow(row: FeatureRow): FeatureRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureId: row.feature_id,
    title: row.title,
    reviewGateMode: row.review_gate_mode,
    gitBranch: row.git_branch,
    status: row.status,
    activeSpecRevisionId: row.active_spec_revision_id ?? null,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at)
  };
}

export class ProjectFeatureRepository {
  readonly #db: TransactionalDatabase;

  public constructor(db: TransactionalDatabase) {
    this.#db = db;
  }

  public async createProject(
    input: CreateProjectInput,
    executor: SqlExecutor = this.#db
  ): Promise<ProjectRecord> {
    const id = input.id ?? randomUUID();
    const result = await executor.query<ProjectRow>(
      `
      INSERT INTO projects (
        id, project_key, name, repo_root, unity_project_path,
        unity_editor_version, default_review_gate_mode
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *
      `,
      [
        id,
        input.projectKey.trim(),
        input.name.trim(),
        input.repoRoot.trim(),
        input.unityProjectPath.trim(),
        input.unityEditorVersion ?? null,
        input.defaultReviewGateMode ?? "per_task"
      ]
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to insert project row.");
    }
    return mapProjectRow(row);
  }

  public async getProjectById(
    id: string,
    executor: SqlExecutor = this.#db
  ): Promise<ProjectRecord | undefined> {
    const result = await executor.query<ProjectRow>("SELECT * FROM projects WHERE id = $1", [id]);
    return result.rows[0] !== undefined ? mapProjectRow(result.rows[0]) : undefined;
  }

  public async getProjectByKey(
    projectKey: string,
    executor: SqlExecutor = this.#db
  ): Promise<ProjectRecord | undefined> {
    const result = await executor.query<ProjectRow>(
      "SELECT * FROM projects WHERE project_key = $1",
      [projectKey]
    );
    return result.rows[0] !== undefined ? mapProjectRow(result.rows[0]) : undefined;
  }

  public async listProjects(
    executor: SqlExecutor = this.#db
  ): Promise<readonly ProjectRecord[]> {
    const result = await executor.query<ProjectRow>(
      "SELECT * FROM projects ORDER BY created_at ASC"
    );
    return result.rows.map(mapProjectRow);
  }

  public async listFeaturesByProject(
    projectId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly FeatureRecord[]> {
    const result = await executor.query<FeatureRow>(
      "SELECT * FROM features WHERE project_id = $1 ORDER BY created_at DESC",
      [projectId]
    );
    return result.rows.map(mapFeatureRow);
  }

  public async createFeature(
    input: CreateFeatureInput,
    executor: SqlExecutor = this.#db
  ): Promise<FeatureRecord> {
    const id = input.id ?? randomUUID();
    const gitBranch = input.gitBranch ?? `feat/${input.featureId}`;
    const result = await executor.query<FeatureRow>(
      `
      INSERT INTO features (
        id, project_id, feature_id, title, review_gate_mode, git_branch
      )
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
      `,
      [
        id,
        input.projectId,
        input.featureId,
        input.title.trim(),
        input.reviewGateMode ?? "per_task",
        gitBranch
      ]
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to insert feature row.");
    }
    return mapFeatureRow(row);
  }

  public async getFeatureById(
    id: string,
    executor: SqlExecutor = this.#db
  ): Promise<FeatureRecord | undefined> {
    const result = await executor.query<FeatureRow>("SELECT * FROM features WHERE id = $1", [id]);
    return result.rows[0] !== undefined ? mapFeatureRow(result.rows[0]) : undefined;
  }

  public async getFeatureByKey(
    projectId: string,
    featureId: string,
    executor: SqlExecutor = this.#db
  ): Promise<FeatureRecord | undefined> {
    const result = await executor.query<FeatureRow>(
      "SELECT * FROM features WHERE project_id = $1 AND feature_id = $2",
      [projectId, featureId]
    );
    return result.rows[0] !== undefined ? mapFeatureRow(result.rows[0]) : undefined;
  }
}
