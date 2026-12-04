export const name='suna-native-read-directory';
// Catalogue scopes register only the schema. An actual run resolves its
// filesystem services from the selected DSH agent preset on execution.
export const inject=['tools'];
export const executionPlugin={name,inject:['tools','fs','workingDirectory'],apply};

export function apply(ctx){
  ctx.tools.register({
    name:'list_directory',
    description:'List a directory through the runtime filesystem. Relative paths use the current working directory. Set offset to continue a truncated listing.',
    parameters:{type:'object',properties:{path:{type:'string'},offset:{type:'integer',minimum:0}},required:['path'],additionalProperties:false},
    output:{schema:{type:'object',additionalProperties:true},render:(_args,result)=>[{type:'text',text:JSON.stringify(result)}]},
    async execute({path,offset=0},exec){
      const cwd=await ctx.workingDirectory.ensure(exec.agent,exec.signal);
      const target=await ctx.fs.resolve(path,{cwd,signal:exec.signal});
      const entries=await ctx.fs.listDir(target,exec.signal);
      const end=offset+100;
      const result={entries:entries.slice(offset,end).map(({name,type})=>({name,type})),truncated:end<entries.length};
      if(result.truncated)result.nextOffset=end;
      return result;
    },
  });
}
