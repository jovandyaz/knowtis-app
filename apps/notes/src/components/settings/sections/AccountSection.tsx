import { useTranslation } from 'react-i18next';

import { useSignOut } from '@/auth/use-sign-out';
import { useSettingsStore } from '@/stores/settings.store';
import { LogOut } from 'lucide-react';

import { Button } from '@knowtis/design-system';

import { SectionHeader } from '../SectionHeader';

export function AccountSection() {
  const { t } = useTranslation('common');
  const signOut = useSignOut();
  const close = useSettingsStore((s) => s.close);

  const handleLogout = () => {
    close();
    signOut();
  };

  return (
    <div className="space-y-6">
      <SectionHeader
        title={t('settings.sections.account')}
        description={t('settings.descriptions.account')}
      />

      <div className="space-y-4">
        <Button
          type="button"
          variant="destructive"
          onClick={handleLogout}
          className="gap-2"
        >
          <LogOut className="h-4 w-4" />
          {t('nav.logOut')}
        </Button>
      </div>
    </div>
  );
}
