// The wire keeps ordered media and text together. Budgeting can omit an exact
// text mirror from a mixed message while still charging its non-text blocks.
export function supplementalMessageBlocks(message, {preserveMediaOrder = true} = {}) {
  const blocks = (message.blocks ?? []).filter(block => block.type !== 'audio');
  const textBlocks = blocks.filter(block => block.type === 'text');
  if (preserveMediaOrder && textBlocks.length !== blocks.length) return blocks;
  if (textBlocks.length && textBlocks.map(block => block.text ?? '').join('') === message.text) {
    return blocks.filter(block => block.type !== 'text');
  }
  return blocks;
}
