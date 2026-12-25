import {copyFile,stat,utimes} from 'node:fs/promises';

/**
 * Copies a Git index for use as GIT_INDEX_FILE, with its time. Git compares the content of a file changed at or after the index was
 * written, because its size and time alone may not show the change; a copy that is newer than the original loses that, and an edit of
 * the same size made right after a commit goes unseen. Whole seconds, rounded down: too old only means more files are compared.
 */
export async function copyGitIndex(from:string,to:string):Promise<void>{
 const seconds=Math.floor((await stat(from)).mtimeMs/1000);
 await copyFile(from,to);
 await utimes(to,seconds,seconds);
}
