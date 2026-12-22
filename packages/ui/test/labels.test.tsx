import { act } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { Dialog } from '../src/dialog/dialog';
import { Drawer } from '../src/drawer/drawer';
import { Toast } from '../src/feedback/toast';
import { PasswordInput } from '../src/field/password-input';
import { UiLabelsProvider, type UiLabelsOverrides } from '../src/labels/labels';
import { Pagination } from '../src/table/pagination';
import { Table, type TableColumn } from '../src/table/table';
import { all, click, mount, one, type Mounted } from './dom';

let mounted: Mounted | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
});

/** A host speaking French, as `@lody/components` would state it from i18next. */
const FRENCH: UiLabelsOverrides = {
  close: 'Fermer',
  passwordInput: { show: 'Afficher le mot de passe', hide: 'Masquer le mot de passe' },
  table: { selectAll: 'Tout sélectionner', select: 'Sélectionner la ligne' },
  pagination: {
    root: 'Pagination des pages',
    previous: 'Page précédente',
    next: 'Page suivante',
    page: (page) => `Page n° ${page}`,
    position: (page, pages) => `Page ${page} sur ${pages}`,
    jump: 'Aller à la page',
  },
};

type Row = { id: string; name: string };
const COLUMNS: TableColumn<Row>[] = [{ key: 'name', header: 'Nom', cell: (row) => row.name }];
const ROWS: Row[] = [{ id: 'a', name: 'Alpha' }];

describe('UiLabelsProvider', () => {
  test('a host states the defaults once, and every primitive under it speaks them', async () => {
    const manager = Toast.createManager();
    mounted = await mount(
      <UiLabelsProvider labels={FRENCH}>
        <Toast.Provider manager={manager} />
        <Dialog.Root defaultOpen>
          <Dialog.Content>
            <Dialog.Title>Renommer</Dialog.Title>
            <PasswordInput aria-label="Secret" />
            <Table
              columns={COLUMNS}
              rows={ROWS}
              rowKey={(row) => row.id}
              selected={[]}
              onSelectedChange={() => {}}
            />
            <Pagination page={2} pages={3} onPageChange={() => {}} />
            <Pagination layout="compact" page={4} pages={120} onPageChange={() => {}} />
          </Dialog.Content>
        </Dialog.Root>
      </UiLabelsProvider>
    );
    await act(async () => {
      manager.add({ title: 'Copié', timeout: 0 });
    });

    // The dialog's cross and the toast's read the same host word.
    expect(all('button[aria-label="Fermer"]')).toHaveLength(2);
    expect(all('button[aria-label="Close"]')).toHaveLength(0);

    const reveal = one('button[aria-label="Afficher le mot de passe"]');
    await click(reveal);
    expect(one('button[aria-label="Masquer le mot de passe"]')).toBe(reveal);

    expect(all('[aria-label="Tout sélectionner"]')).toHaveLength(1);
    expect(all('[aria-label="Sélectionner la ligne"]')).toHaveLength(1);

    expect(all('nav[aria-label="Pagination des pages"]')).toHaveLength(2);
    expect(all('[aria-label="Page précédente"]').length).toBeGreaterThan(0);
    expect(all('[aria-label="Page suivante"]').length).toBeGreaterThan(0);
    expect(all('[aria-label="Page n° 3"]')).toHaveLength(1);
    expect(document.body.textContent).toContain('Page 4 sur 120');
  });

  test('an explicit prop still wins over the host, and a nested host restates only its words', async () => {
    mounted = await mount(
      <UiLabelsProvider labels={FRENCH}>
        <UiLabelsProvider labels={{ passwordInput: { show: 'Révéler' } }}>
          <Drawer.Root defaultOpen>
            <Drawer.Content closeLabel="Fermer le panneau">
              <Drawer.Title>Panneau</Drawer.Title>
              <PasswordInput aria-label="Secret" />
              <PasswordInput aria-label="Autre" labels={{ show: 'Voir' }} />
              <Pagination page={1} pages={3} onPageChange={() => {}} labels={{ next: 'Après' }} />
            </Drawer.Content>
          </Drawer.Root>
        </UiLabelsProvider>
      </UiLabelsProvider>
    );

    expect(all('button[aria-label="Fermer le panneau"]')).toHaveLength(1);
    expect(all('button[aria-label="Fermer"]')).toHaveLength(0);
    expect(all('button[aria-label="Révéler"]')).toHaveLength(1);
    expect(all('button[aria-label="Voir"]')).toHaveLength(1);
    // Untouched by the nested host, so still the outer host's.
    expect(all('[aria-label="Page précédente"]')).toHaveLength(1);
    expect(all('[aria-label="Après"]')).toHaveLength(1);
  });

  test('without a host the primitives keep their English defaults', async () => {
    mounted = await mount(
      <Dialog.Root defaultOpen>
        <Dialog.Content>
          <Dialog.Title>Rename</Dialog.Title>
          <PasswordInput aria-label="Secret" />
        </Dialog.Content>
      </Dialog.Root>
    );
    expect(all('[role="dialog"] button[aria-label="Close"]')).toHaveLength(1);
    expect(all('button[aria-label="Show password"]')).toHaveLength(1);
  });
});
