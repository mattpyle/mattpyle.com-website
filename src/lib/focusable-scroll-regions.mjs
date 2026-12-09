/**
 * @type {import('satteri').MdastPluginDefinition}
 */
export const focusableScrollRegionsMdastPlugin = {
  name: 'focusable-scroll-regions',
  table(node, ctx) {
    ctx.wrapNode(node, {
      type: 'paragraph',
      data: { hName: 'div', hProperties: { class: 'prose-scroll', tabindex: '0' } },
      children: [],
    });
  },
};

/** @type {import('satteri').HastPluginDefinition} */
export const focusableCodeBlocksHastPlugin = {
  name: 'focusable-code-blocks',
  element: {
    filter: ['pre'],
    visit(node, ctx) {
      ctx.setProperty(node, 'tabIndex', 0);
    },
  },
};
