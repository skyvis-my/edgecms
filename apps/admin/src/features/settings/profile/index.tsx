import { ContentSection } from '../components/content-section'
import { PluginsPanel } from '@/features/plugins/plugins-panel'
import { ProfileForm } from './profile-form'

export function SettingsProfile() {
  return (
    <ContentSection title='Profile' desc='This is how others will see you on the site.'>
      <div className='space-y-10'>
        <ProfileForm />
        <PluginsPanel />
      </div>
    </ContentSection>
  )
}
