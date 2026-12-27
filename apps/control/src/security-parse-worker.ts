import {parentPort,workerData} from 'node:worker_threads';
import {parseLockfiles,type LockfileInput} from './security-lockfiles.ts';
import {checkWorkflows,type WorkflowContext} from './security-workflows.ts';

// One batch per worker (security-snapshot.ts parseInWorker, workflowsInWorker): the thread ends with it.
export type ParseJob={files:readonly LockfileInput[];workflows?:WorkflowContext};
const job=workerData as ParseJob;
parentPort!.postMessage(job.workflows?checkWorkflows(job.files,job.workflows):parseLockfiles(job.files));
