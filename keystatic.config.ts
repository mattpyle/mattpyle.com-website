import { config, fields, collection } from '@keystatic/core';
import { block } from '@keystatic/core/content-components';

export default config({
  storage: { kind: 'local' },
  ui: {
    brand: { name: 'mattpyle.com' },
  },
  collections: {
    writing: collection({
      label: 'Writing',
      slugField: 'title',
      path: 'src/content/writing/*',
      format: { contentField: 'content' },
      entryLayout: 'content',
      columns: ['title', 'date'],
      schema: {
        title: fields.slug({
          name: { label: 'Title', validation: { isRequired: true } },
        }),
        date: fields.date({
          label: 'Date',
          validation: { isRequired: true },
        }),
        updated: fields.date({ label: 'Updated' }),
        tags: fields.array(fields.text({ label: 'Tag' }), {
          label: 'Tags',
          itemLabel: (props) => props.value,
        }),
        draft: fields.checkbox({ label: 'Draft', defaultValue: false }),
        description: fields.text({
          label: 'Description',
          multiline: true,
          validation: { isRequired: true },
        }),
        image: fields.text({ label: 'Image (OG card override)' }),
        seoTitle: fields.text({ label: 'SEO title' }),
        seoDescription: fields.text({ label: 'SEO description', multiline: true }),
        hero: fields.image({
          label: 'Hero image',
          directory: 'src/assets/writing',
          publicPath: '../../assets/writing/',
        }),
        heroAlt: fields.text({
          label: 'Hero alt text',
          description: 'What the image tells the reader. Leave empty for a purely decorative hero, which renders alt="".',
        }),
        content: fields.mdx({
          label: 'Content',
          extension: 'md',
          components: {
            Video: block({
              label: 'Video',
              description: 'A self-hosted MP4 from public/video/, with a poster frame.',
              schema: {
                src: fields.text({
                  label: 'MP4 path',
                  description: 'Site-absolute, e.g. /video/chatgpt-site-tools.mp4',
                  validation: { isRequired: true },
                }),
                poster: fields.text({
                  label: 'Poster image path',
                  description: 'Site-absolute, e.g. /video/chatgpt-site-tools-poster.jpg',
                  validation: { isRequired: true },
                }),
                width: fields.integer({
                  label: 'Width (px)',
                  validation: { isRequired: true, min: 1 },
                }),
                height: fields.integer({
                  label: 'Height (px)',
                  validation: { isRequired: true, min: 1 },
                }),
              },
            }),
          },
          options: {
            image: {
              directory: 'src/assets/writing',
              publicPath: '../../assets/writing/',
            },
          },
        }),
      },
    }),
  },
});
