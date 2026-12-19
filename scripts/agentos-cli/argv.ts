/**
 * A subcommand's arguments without `--home <dir>` (the launcher already read it), and the option readers the subcommands share:
 * `take(name)` removes `name <value>` and returns the value (a missing value or another option is an error), `flag(name)` removes a
 * bare switch and says whether it was there. Whatever is left in `args` is positional.
 */
export function commandArgs(argv:readonly string[]){
 const args=[...argv];
 const take=(name:string)=>{const index=args.indexOf(name);if(index<0)return undefined;const value=args[index+1];args.splice(index,2);if(value===undefined||value.startsWith('--'))throw new Error(name+' 뒤에 값이 필요합니다.');return value;};
 const flag=(name:string)=>{const index=args.indexOf(name);if(index<0)return false;args.splice(index,1);return true;};
 const homeIndex=args.indexOf('--home');if(homeIndex>=0)args.splice(homeIndex,2);
 return {args,take,flag};
}
