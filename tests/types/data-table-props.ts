import type { ComponentProps } from 'astro/types';
import type DataTable from '../../src/components/DataTable.astro';

type DataTableProps = ComponentProps<typeof DataTable>;

export const everyDataTableChoosesItsScrollRegion: DataTableProps[] = [
  // @ts-expect-error a DataTable names its scroll region, or says it fits the width.
  { class: 'schema-table' },
  // @ts-expect-error a DataTable takes one choice, not two.
  { scrollLabel: 'Inputs', fitsWidth: true },
  { scrollLabel: 'Inputs' },
  { scrollLabelledby: 'heading-id' },
  { fitsWidth: true },
];
