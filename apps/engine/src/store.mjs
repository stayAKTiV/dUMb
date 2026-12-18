import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createId, PROFILES } from './core.mjs';

const emptyState = () => ({ schemaVersion: 1, projects: [], jobs: [] });

export class JsonStore {
  #state = emptyState();
  #writeQueue = Promise.resolve();

  constructor(dataDir) {
    this.dataDir = resolve(dataDir);
    this.statePath = join(this.dataDir, 'state.json');
  }

  async init() {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    try {
      const data = JSON.parse(await readFile(this.statePath, 'utf8'));
      if (data.schemaVersion !== 1 || !Array.isArray(data.projects) || !Array.isArray(data.jobs)) throw new Error('unsupported state schema');
      this.#state = data;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`Stored project state is invalid: ${error.message}`);
      await this.#persist(this.#state);
    }
    return this;
  }

  async #persist(state) {
    await mkdir(dirname(this.statePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.statePath}.${createId()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.statePath);
  }

  async update(mutator) {
    const operation = this.#writeQueue.then(async () => {
      const draft = structuredClone(this.#state);
      const result = mutator(draft);
      await this.#persist(draft);
      this.#state = draft;
      return result;
    });
    this.#writeQueue = operation.catch(() => {});
    return operation;
  }

  async listProjects() {
    await this.#writeQueue;
    return structuredClone(this.#state.projects).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getProject(projectId) {
    await this.#writeQueue;
    const project = this.#state.projects.find((item) => item.id === projectId);
    return project ? structuredClone(project) : null;
  }

  async createProject({ name, profile = 'biography', clipDuration = 30 }) {
    if (!PROFILES[profile]) throw new Error(`Unknown analysis profile: ${profile}`);
    if (!Number.isInteger(clipDuration) || clipDuration < 5 || clipDuration > 120) throw new Error('Clip duration must be an integer between 5 and 120 seconds');
    const project = {
      id: createId(), name, profile, clipDuration, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      sources: [], exports: [], uploadSessions: [], archives: [], rights: {
        sourceTitle: '', sourceUrl: '', rightsHolder: '', licence: '', territory: '', acquiredAt: null,
        operator: '', usageNotes: '', supportingEvidence: '', status: 'UNKNOWN',
      },
    };
    await this.update((state) => state.projects.push(project));
    return project;
  }

  async findSource(sourceId) {
    await this.#writeQueue;
    for (const project of this.#state.projects) {
      const source = project.sources.find((item) => item.id === sourceId);
      if (source) return { project: structuredClone(project), source: structuredClone(source) };
    }
    return null;
  }

  async mutateProject(projectId, mutator) {
    let result;
    await this.update((state) => {
      const project = state.projects.find((item) => item.id === projectId);
      if (!project) throw Object.assign(new Error('Project not found'), { statusCode: 404 });
      result = mutator(project, state);
      project.updatedAt = new Date().toISOString();
    });
    return result;
  }

  async mutateSource(sourceId, mutator) {
    let result;
    await this.update((state) => {
      const project = state.projects.find((item) => item.sources.some((source) => source.id === sourceId));
      if (!project) throw Object.assign(new Error('Source not found'), { statusCode: 404 });
      const source = project.sources.find((item) => item.id === sourceId);
      result = mutator(source, project, state);
      source.updatedAt = new Date().toISOString();
      project.updatedAt = new Date().toISOString();
    });
    return result;
  }

  async getJob(jobId) {
    await this.#writeQueue;
    const job = this.#state.jobs.find((item) => item.id === jobId);
    return job ? structuredClone(job) : null;
  }

  async listJobs({ projectId, sourceId } = {}) {
    await this.#writeQueue;
    return structuredClone(this.#state.jobs.filter((job) => (!projectId || job.projectId === projectId) && (!sourceId || job.sourceId === sourceId)));
  }

  async addJob(job) {
    await this.update((state) => state.jobs.push(job));
    return job;
  }

  async mutateJob(jobId, mutator) {
    let result;
    await this.update((state) => {
      const job = state.jobs.find((item) => item.id === jobId);
      if (!job) throw Object.assign(new Error('Job not found'), { statusCode: 404 });
      result = mutator(job, state);
      job.updatedAt = new Date().toISOString();
    });
    return result;
  }
}

export function publicProject(project) {
  return {
    ...project,
    sources: project.sources.map(({ filePath, posterPath, ...source }) => ({
      ...source,
      hasMediaFile: Boolean(filePath),
      mediaUrl: `/api/sources/${source.id}/file`,
      posterUrl: posterPath ? `/api/sources/${source.id}/poster` : null,
    })),
    exports: project.exports.map(({ filePath, distributionFilePath, ...asset }) => ({
      ...asset,
      hasMediaFile: Boolean(filePath),
      fileUrl: `/api/exports/${asset.id}/file`,
      ...(asset.kind === 'AUDIO_MASTER' ? { masterUrl: `/api/audio-exports/${asset.id}/master`, distributionUrl: `/api/audio-exports/${asset.id}/distribution` } : {}),
    })),
    uploadSessions: (project.uploadSessions ?? []).map(({ filePath, ...session }) => ({ ...session, hasPartialFile: Boolean(filePath) })),
    archives: (project.archives ?? []).map(({ filePath, ...archive }) => ({ ...archive, fileUrl: `/api/archives/${archive.id}/file` })),
  };
}
