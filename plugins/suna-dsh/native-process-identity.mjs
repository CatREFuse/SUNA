/** Existing macOS process observer, extended to recognize sandbox inheritance
 * after a program starts a new session. Apple Silicon uses a different ABI
 * for variadic arguments; call libffi directly on the system Ruby (2.6). */
export const macProcessProbe = String.raw`
require 'fiddle' unless ARGV.empty?
def profile_query
  ffi = Fiddle.dlopen('/usr/lib/libffi.dylib')
  sandbox = Fiddle.dlopen('/usr/lib/libsandbox.1.dylib')
  int = Fiddle::TYPE_INT
  pointer = Fiddle::TYPE_VOIDP
  int_type = ffi['ffi_type_sint32']
  ptr_type = ffi['ffi_type_pointer']
  types = [int_type, ptr_type, int_type, ptr_type].pack('J*')
  cif = Fiddle::Pointer.malloc(256)
  prep = Fiddle::Function.new(ffi['ffi_prep_cif_var'], [pointer,int,int,int,pointer,pointer], int)
  abort 'cannot initialize macOS task identity' unless prep.call(cif,Fiddle::Function::DEFAULT,3,4,int_type,types)==0
  call = Fiddle::Function.new(ffi['ffi_call'], [pointer,pointer,pointer,pointer], Fiddle::TYPE_VOID)
  check = sandbox['sandbox_check']
  operation = Fiddle::Pointer["file-read-data\0"]
  operation_ref = Fiddle::Pointer[[operation.to_i].pack('J')]
  filter = Fiddle::Pointer[[1].pack('i!')]
  result = Fiddle::Pointer.malloc(16)
  lambda do |pid, path|
    pid_ref = Fiddle::Pointer[[pid].pack('i!')]
    source = Fiddle::Pointer[path+"\0"]
    source_ref = Fiddle::Pointer[[source.to_i].pack('J')]
    params = [pid_ref.to_i,operation_ref.to_i,filter.to_i,source_ref.to_i].pack('J*')
    call.call(cif,check,result,params)
    result[0,4].unpack1('i!')
  end
end
matched = ARGV.empty? ? nil : profile_query
# Ownership comes only from the current OS UID and the inherited pair
# of effective profile decisions. Unconfined and unrelated sandboxes differ.
matches = ->(pid) { matched.call(pid,ARGV[0])==0 && matched.call(pid,ARGV[1])==1 }
owned = []
IO.popen(['/bin/ps','-axo','uid=,pid=,ppid=,pgid=']) do |io|
  io.each_line do |line|
    uid,pid,ppid,pgid = line.split.map(&:to_i)
    next if uid != Process.uid
    begin
      session = Process.getsid(pid)
      in_profile = matched && matches.call(pid)
      owned << pid if in_profile
      puts [pid,ppid,pgid,session,in_profile ? 1 : 0].join(' ')
    rescue Errno::ESRCH, Errno::EPERM
    end
  end
end
if ARGV[2]=='drain'
  stopped = []
  owned.each do |pid|
    begin
      next unless matches.call(pid)
      Process.kill('STOP',pid)
      stopped << pid
    rescue Errno::ESRCH
    end
  end
  stopped.each do |pid|
    begin
      Process.kill('KILL',pid)
    rescue Errno::ESRCH
    end
  end
end
`;
