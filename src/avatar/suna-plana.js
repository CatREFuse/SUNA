// SUNA's GrokMark state/recipe/expression keys, plus the Plana Cubism sample and pet controls.
const states = new Map();
function group(keys, motion, face = 'auto') {
  for (const key of keys.split(' ')) states.set(key.toLowerCase(), { motion: 'Plana_Personal_' + motion, face });
}
group('idle Idle_B orbit progress loading logo Logo_A Logo_B', 'Idle');
group('listening Idle_D waiting receiving', 'Listen', 'calm');
group('thinking writing working running computing controlling working_a working_b', 'Sleeve', 'inspecting');
group('Working_C Working_D radar searching', 'UmbrellaCheck', 'inspecting');
group('Working_E sending uploading', 'UmbrellaRest');
group('Working_F notifying alerting', 'UmbrellaTap', 'surprised');
group('streaming dictating Streaming_A Streaming_B Streaming_C tap touch nod Rotation_C approving', 'Acknowledge');
group('blocked Blocked_A suspicious squinted angry', 'Shake', 'squinted');
group('confused', 'Inspect', 'confused');
group('failed Blocked_B sad', 'Breathe', 'sad');
group('bored drowsy Blocked_C powering-down sleepy', 'Yawn', 'sleepy');
group('humming', 'Breathe', 'sleepy');
group('waking surprised scared spawning', 'Inspect', 'surprised');
group('finished happy excited laughing celebrate Done_A Done_B Done_C Rotation_A Smile', 'Happy', 'happy');
group('proud Marketing_B Marketing_D', 'UmbrellaRest', 'happy');
group('curious inspecting turntable Rotation_B', 'Inspect', 'inspecting');
group('playful Bodymoves_A Marketing_A Marketing_C showcase Idle_A spin', 'Stretch');
group('shy', 'Shy', 'shy');
group('dragging bouncing bounce', 'Pickup', 'auto');
group('shake', 'Shake');
group('blink', 'Idle', 'blink');

group('headpat', 'Headpat');
group('headrub', 'HeadRub');
group('holdhands', 'HoldHands');
group('coding macbook working working_a working_b working_c working_d working_e working_f writing running computing controlling', 'MacBook', 'inspecting');
group('tablet reading', 'Tablet');
group('sleeping bedsleep', 'BedSleep');
group('groundwatch', 'GroundWatch');

const expressions = new Map([
  ['neutral','neutral'], ['calm','calm'], ['happy','happy'], ['smile','happy'],
  ['surprised','surprised'], ['sad','sad'], ['sleepy','sleepy'], ['squinted','squinted'],
  ['inspecting','inspecting'], ['confused','confused'], ['angry','angry'], ['blink','blink'],
  ['aa','speaking'], ['speaking','speaking'], ['shy','shy'], ['yawn','yawn'],
]);
const key = value => typeof value === 'string' ? value.trim().toLowerCase() : '';

export function resolveSunaCue({ state, motion, expression } = {}) {
  const choice = states.get(key(motion)) ?? states.get(key(state));
  const face = expressions.get(key(expression));
  if (!choice && !face) return null;
  return { motion: choice?.motion, face: face ?? choice?.face ?? 'auto' };
}
