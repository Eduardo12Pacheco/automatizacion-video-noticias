import { randomUUID } from 'node:crypto';

import {
  AdapterUnavailableError,
  ClusterTopics,
  CreateVideoProject,
  DecideApproval,
  DiscoverNews,
  DraftScript,
  JobQueue,
  SaveScriptDraft,
  ManualCreateVideoProject,
  PublishScript,
  RefreshSearch,
  Scheduler,
  buildReadModels,
  createExportDocument,
} from '@newsroom/core';

function unavailable(portName) {
  return async () => {
    throw new AdapterUnavailableError(`${portName} adapter is not configured`);
  };
}

function withDefaults(adapter, methods) {
  if (!adapter) {
    const missing = {};
    for (const method of methods) missing[method] = unavailable(method);
    return missing;
  }
  // Class adapters expose their methods on the prototype; spreading an
  // instance would silently drop them and turn a working adapter into the
  // "not configured" fallback.
  const output = Object.create(Object.getPrototypeOf(adapter));
  Object.assign(output, adapter);
  for (const method of methods) {
    if (typeof output[method] !== 'function') output[method] = unavailable(method);
  }
  return output;
}

const DEFAULT_DRAFT_RETRY = { maxAttempts: 3, delayMs: 15_000 };

function resolveDraftRetry({ maxAttempts, delayMs } = {}) {
  const attempts = Number(maxAttempts);
  const delay = Number(delayMs);
  return {
    maxAttempts: Number.isSafeInteger(attempts) && attempts >= 1 ? attempts : DEFAULT_DRAFT_RETRY.maxAttempts,
    delayMs: Number.isFinite(delay) && delay >= 0 ? delay : DEFAULT_DRAFT_RETRY.delayMs,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * DraftScript reports "retry_later" for temporary model problems (an
 * overloaded provider or a draft outside the word range) and puts the job
 * back to pending. The n8n original re-polled pending jobs on a cron; here the
 * queued handler re-enqueues itself a bounded number of times and then fails
 * the job with the last error, so a job can never stay pending forever.
 */
function draftScriptHandler({ draftScript, repository, retry, logger, getQueue }) {
  return async (payload = {}) => {
    const attempt = Number.isSafeInteger(payload.attempt) && payload.attempt > 1 ? payload.attempt : 1;
    if (attempt > 1 && retry.delayMs > 0) await sleep(retry.delayMs);
    const result = await draftScript.execute(payload);
    if (result?.status === 'failed' || result?.status === 'skipped') {
      // A failed or unclaimable draft resolves without throwing, so the queue
      // would record it as completed with no trace in the logs.
      logger?.error?.(`draft-script ${result.status}`, { id_noticia: payload.id_noticia, attempt, error: result.error ?? result.reason ?? null });
    }
    if (result?.status !== 'retry_later') return result;
    if (attempt < retry.maxAttempts) {
      logger?.warn?.('draft-script will retry', { id_noticia: payload.id_noticia, attempt, max_attempts: retry.maxAttempts, error: result.error });
      getQueue().enqueue('draft-script', { ...payload, attempt: attempt + 1 });
      return result;
    }
    const error = `Gave up after ${attempt} attempts: ${result.error}`;
    logger?.error?.('draft-script failed', { id_noticia: payload.id_noticia, attempt, error });
    const job = await repository.failScriptJob({ idNoticia: payload.id_noticia, error });
    return { status: 'failed', error, job };
  };
}

/**
 * Composition root for the core use cases. It injects the local adapters
 * (Ollama, trafilatura, SearXNG, python-docx, …); without them the API still
 * serves read models and fails write endpoints with a clear 503.
 */
export function createCoreRuntime({ repository, adapters = {}, discovery = {}, draftRetry = {}, now = () => new Date(), logger = console } = {}) {
  if (!repository) throw new Error('repository is required');
  const llm = adapters.llm || null;
  const newsSource = withDefaults(adapters.newsSource, ['fetchFeed']);
  const articleExtractor = withDefaults(adapters.articleExtractor, ['extract']);
  const imageSearch = adapters.imageSearch || null;
  const documentExport = adapters.documentExport
    ? withDefaults(adapters.documentExport, ['createDocument', 'exportDocument'])
    : null;
  const workflowTrigger = adapters.workflowTrigger || null;
  const notification = adapters.notification || null;
  const channelFeed = adapters.channelFeed || null;
  const mediaDownload = adapters.mediaDownload || null;
  const tts = adapters.tts || null;
  const asr = adapters.asr || null;
  const translation = adapters.translation || null;
  const videoRenderer = adapters.videoRenderer || null;
  const auth = adapters.auth || null;

  const createVideoProject = new CreateVideoProject({ repository, now });
  const discoverNews = new DiscoverNews({
    repository,
    newsSource,
    llm,
    ...(discovery.feedUrl ? { feedUrl: discovery.feedUrl } : {}),
    ...(Array.isArray(discovery.players) && discovery.players.length ? { players: discovery.players } : {}),
    now,
  });
  const clusterTopics = new ClusterTopics({ repository, llm, now });
  const decideApproval = new DecideApproval({ repository });
  const draftScript = new DraftScript({ repository, articleExtractor, llm, now });
  const createId = () => randomUUID();
  const publishScript = new PublishScript({
    repository,
    createId,
    createVideoProject,
    llm,
    documentExport,
    imageSearch,
    now,
  });
  const manualCreateVideoProject = new ManualCreateVideoProject({ repository, imageSearch, now, createId });
  const refreshSearch = new RefreshSearch({ repository, discoverNews, clusterTopics, now });
  const exportDocument = createExportDocument({ repository, documentExport: documentExport || withDefaults(null, ['exportDocument']) });
  const readModels = buildReadModels({ repository });

  const jobQueue = new JobQueue({
    logger,
    handlers: {
      'refresh-search': (payload) => refreshSearch.processRun(payload.run_id, { window: payload.window }),
      'publish-script': (payload) => publishScript.process(payload.job_id),
      'manual-video': (payload) => manualCreateVideoProject.process(payload.job_id),
      'draft-script': draftScriptHandler({
        draftScript,
        repository,
        retry: resolveDraftRetry(draftRetry),
        logger,
        getQueue: () => jobQueue,
      }),
    },
    // With the optional n8n trigger enabled, n8n owns the notification
    // workflow. Completion events stay small and contain no article or secret
    // content.
    onComplete: workflowTrigger
      ? (job) => workflowTrigger.trigger('job-completed', {
        job_id: job.id,
        job_name: job.name,
        status: job.status,
        finished_at: job.finished_at,
        subject_id: job.payload?.id_noticia || job.payload?.job_id || job.payload?.run_id || null,
      })
      : null,
  });
  const scheduler = new Scheduler({ logger });

  return {
    useCases: {
      decideApproval,
      draftScript,
      publishScript,
      manualCreateVideoProject,
      refreshSearch,
      exportDocument,
      saveScriptDraft: new SaveScriptDraft({ repository }),
    },
    readModels,
    jobQueue,
    scheduler,
    adapters: {
      llm,
      newsSource,
      articleExtractor,
      imageSearch,
      documentExport,
      workflowTrigger,
      notification,
      channelFeed,
      mediaDownload,
      tts,
      asr,
      translation,
      videoRenderer,
      auth,
    },
  };
}
