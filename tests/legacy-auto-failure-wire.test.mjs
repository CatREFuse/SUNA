import test from 'node:test';import assert from 'node:assert/strict';
import {isBridgeFailure} from '../plugins/suna-dsh/model-recovery.mjs';
import {runFailureState,runFailureNotice} from '../src/core/run-failure-notice.mjs';
test('precise legacy errors survive Client classification and show maintenance rather than model retry advice',()=>{
 for(const code of ['LEGACY_AUTO_RESTORE_REQUIRED','LEGACY_AUTO_RECOVERY_CONFLICT']){assert(isBridgeFailure(code));assert.equal(runFailureState({code}).code,code);assert.match(runFailureNotice({},code),/会话.*(维护|冲突)/);assert.doesNotMatch(runFailureNotice({},code),/模型请求失败/);}
 assert(!isBridgeFailure('LEGACY_AUTO_SIMILAR_UNREVIEWED'));
});
