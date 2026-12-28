export function withUpdateLock<T>(home:string,work:()=>Promise<T>):Promise<T>;
export function sumFor(sums:string,name:string):string|null;
export function installRescue(options:{home:string;root:string;env?:NodeJS.ProcessEnv;launcher?:string;seed?:boolean}):Promise<boolean>;
export function main(args?:string[],options?:{env?:NodeJS.ProcessEnv;tty?:boolean;io?:(text:string)=>void;space?:(path:string)=>Promise<number>;healthMs?:number}):Promise<number>;
export function hasRescueJournal(home:string):Promise<boolean>;
