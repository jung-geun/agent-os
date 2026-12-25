import {parentPort} from 'node:worker_threads';
import {planOutput} from './output-plan.ts';
parentPort!.on('message',([raw,limit,save]:[string,number,boolean])=>parentPort!.postMessage(planOutput(raw,limit,save)));
