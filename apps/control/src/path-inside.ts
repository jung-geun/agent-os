import {isAbsolute,relative,sep} from 'node:path';

/**
 * Whether `path` is `base` itself or lies below it. Both are compared as given (resolve them and their symlinks first where that
 * matters); a sibling such as `/work-other` for base `/work` is outside.
 */
export function pathInside(base:string,path:string):boolean{
 const rel=relative(base,path);
 return rel===''||!rel.startsWith('..'+sep)&&rel!=='..'&&!isAbsolute(rel);
}
