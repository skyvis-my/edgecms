import { zodResolver } from '@hookform/resolvers/zod'
import { useNavigate } from '@tanstack/react-router'
import { CheckIcon, ChevronsUpDown, Trash2, UserPlus } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { useForm, type FieldError, type UseFormReturn } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from 'zod'
import { logger } from '@/lib/logger'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import { DEFAULT_ASSET_ALLOWED_MIME_TYPES } from '@/features/assets/file-policy'
import { triggerSyncLazy } from '@/features/sync/trigger-sync-lazy'
import { CANONICAL_LOCALES } from '@/lib/locales'
import { slugify } from '@/lib/slugify'
import { cn } from '@/lib/utils'
import {
  TENANT_USER_ROLES,
  TENANT_STATUSES,
  type TenantDetail,
  type TenantStatus,
  type TenantUserRole,
  useAddTenantUser,
  useCreateTenant,
  useDeleteTenant,
  useRemoveTenantUser,
  useUpdateTenant,
  useUpdateTenantUserRole,
} from '../api'

const DEFAULT_MEDIA_UPLOAD_MAX_MB = 5
const DEFAULT_MEDIA_UPLOAD_MAX_DIMENSION = 2048
const BYTES_PER_MB = 1024 * 1024
const DEFAULT_MEDIA_ALLOWED_MIME_TYPES_TEXT = DEFAULT_ASSET_ALLOWED_MIME_TYPES.join('\n')

const tenantFormSchema = z.object({
  name: z.string().min(1, 'Tenant name is required'),
  slug: z
    .string()
    .min(1, 'Slug is required')
    .regex(/^[a-z0-9-]+$/, 'Slug must contain only lowercase letters, numbers, and hyphens'),
  status: z.enum(TENANT_STATUSES),
  localeCatalog: z.array(z.string().min(1, 'Locale code cannot be empty')).min(1),
  targetUrl: z.string().url('Target URL must be a valid URL').optional().or(z.literal('')),
  corsOrigin: z.string().url('CORS origin must be a valid URL').optional().or(z.literal('')),
  mediaUploadMaxMb: z
    .number()
    .int('Upload cap must be a whole number')
    .min(1, 'Upload cap must be at least 1 MB'),
  mediaUploadMaxDimension: z
    .number()
    .int('Resize cap must be a whole number')
    .min(1, 'Resize cap must be at least 1 px'),
  mediaAllowedMimeTypesText: z.string().min(1, 'Allowed file types are required'),
})

type TenantFormValues = z.infer<typeof tenantFormSchema>

const addUserFormSchema = z.object({
  userId: z.string().min(1, 'User ID is required'),
  role: z.enum(TENANT_USER_ROLES),
})

type AddUserFormValues = z.infer<typeof addUserFormSchema>

type TenantFormProps = {
  tenant?: TenantDetail
  mode: 'create' | 'edit'
}

type LocaleOption = { value: string; label: string }

// Array fields widen FieldError to `FieldError & unknown[]`, so only `message` is safely shared.
type FieldMessage = Pick<FieldError, 'message'>

const localeOptions = CANONICAL_LOCALES

function parseAllowedMimeTypes(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function buildFormDefaultValues(tenant?: TenantDetail): TenantFormValues {
  if (!tenant) {
    return {
      name: '',
      slug: '',
      status: 'active',
      localeCatalog: ['en'],
      targetUrl: '',
      corsOrigin: '',
      mediaUploadMaxMb: DEFAULT_MEDIA_UPLOAD_MAX_MB,
      mediaUploadMaxDimension: DEFAULT_MEDIA_UPLOAD_MAX_DIMENSION,
      mediaAllowedMimeTypesText: DEFAULT_MEDIA_ALLOWED_MIME_TYPES_TEXT,
    }
  }

  return {
    name: tenant.name,
    slug: tenant.slug,
    status: (tenant.status as string) === 'inactive' ? 'disabled' : tenant.status,
    localeCatalog: tenant.localeCatalog?.length ? tenant.localeCatalog : ['en'],
    targetUrl: tenant.targetUrl ?? '',
    corsOrigin: tenant.corsOrigin ?? '',
    mediaUploadMaxMb: Math.max(
      1,
      Math.round((tenant.mediaUploadMaxBytes ?? 5 * 1024 * 1024) / BYTES_PER_MB)
    ),
    mediaUploadMaxDimension: tenant.mediaUploadMaxDimension ?? DEFAULT_MEDIA_UPLOAD_MAX_DIMENSION,
    mediaAllowedMimeTypesText: (tenant.mediaAllowedMimeTypes?.length
      ? tenant.mediaAllowedMimeTypes
      : DEFAULT_ASSET_ALLOWED_MIME_TYPES
    ).join('\n'),
  }
}

function buildTenantPayload(data: TenantFormValues, status?: TenantStatus) {
  return {
    name: data.name,
    slug: data.slug,
    ...(status === undefined ? null : { status }),
    localeCatalog: data.localeCatalog,
    targetUrl: data.targetUrl || undefined,
    corsOrigin: data.corsOrigin || undefined,
    mediaUploadMaxBytes: data.mediaUploadMaxMb * BYTES_PER_MB,
    mediaUploadMaxDimension: data.mediaUploadMaxDimension,
    mediaAllowedMimeTypes: parseAllowedMimeTypes(data.mediaAllowedMimeTypesText),
  }
}

function toggleLocaleValue(selected: string[], locale: string): string[] {
  const nextValues = selected.includes(locale)
    ? selected.filter((entry) => entry !== locale)
    : [...selected, locale]

  return nextValues.length > 0 ? nextValues : ['en']
}

function triggerSyncIfOnline(logLabel: string) {
  if (!navigator.onLine) return

  void triggerSyncLazy().catch((syncError) => {
    logger.error(logLabel, syncError)
  })
}

function getSubmitLabel(mode: TenantFormProps['mode'], isSubmitting: boolean): string {
  if (isSubmitting) return 'Saving...'
  return mode === 'create' ? 'Create Tenant' : 'Update Tenant'
}

type FormFieldProps = {
  label: string
  htmlFor: string
  error?: FieldMessage
  hint?: ReactNode
  className?: string
  children: ReactNode
}

function FormField({ label, htmlFor, error, hint, className = 'space-y-2', children }: FormFieldProps) {
  return (
    <div className={className}>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {error && (
        <p className='text-sm text-red-600' role='alert' aria-live='polite'>
          {error.message}
        </p>
      )}
      {hint && <p className='text-xs text-muted-foreground'>{hint}</p>}
    </div>
  )
}

type LocaleCatalogFieldProps = {
  selectedLocales: string[]
  error?: FieldMessage
  open: boolean
  onOpenChange: (open: boolean) => void
  onToggleLocale: (locale: string) => void
  disabled: boolean
}

function LocaleCatalogField({
  selectedLocales,
  error,
  open,
  onOpenChange,
  onToggleLocale,
  disabled,
}: LocaleCatalogFieldProps) {
  return (
    <div className='space-y-2'>
      <Label htmlFor='localeCatalog'>Locale Catalog</Label>
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger asChild>
          <Button
            id='localeCatalog'
            type='button'
            variant='outline'
            role='combobox'
            aria-expanded={open}
            className='w-full justify-between'
            disabled={disabled}
          >
            {selectedLocales.length > 0 ? selectedLocales.join(', ') : 'Select locales...'}
            <ChevronsUpDown className='ml-2 size-4 shrink-0 opacity-50' />
          </Button>
        </PopoverTrigger>
        <PopoverContent className='w-[var(--radix-popover-trigger-width)] p-0' align='start'>
          <Command>
            <CommandInput placeholder='Filter locales...' />
            <CommandList>
              <CommandEmpty>No locale found.</CommandEmpty>
              <CommandGroup>
                {localeOptions.map((option) => (
                  <LocaleOptionRow
                    key={option.value}
                    option={option}
                    isSelected={selectedLocales.includes(option.value)}
                    onToggle={onToggleLocale}
                  />
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      <p className='text-xs text-muted-foreground'>
        Select one or more locales. Use the filter input to quickly find locale codes.
      </p>
      {error && (
        <p className='text-sm text-red-600' role='alert' aria-live='polite'>
          {error.message}
        </p>
      )}
    </div>
  )
}

function LocaleOptionRow({
  option,
  isSelected,
  onToggle,
}: {
  option: LocaleOption
  isSelected: boolean
  onToggle: (locale: string) => void
}) {
  return (
    <CommandItem value={option.label} onSelect={() => onToggle(option.value)}>
      <CheckIcon
        className={cn('mr-2 size-4', isSelected ? 'opacity-100' : 'opacity-0')}
      />
      {option.label}
    </CommandItem>
  )
}

type TenantBasicFieldsProps = {
  form: UseFormReturn<TenantFormValues>
  mode: TenantFormProps['mode']
  isSubmitting: boolean
  localeCatalog: string[]
  localeMenuOpen: boolean
  onLocaleMenuOpenChange: (open: boolean) => void
  onToggleLocale: (locale: string) => void
}

function TenantBasicFields({
  form,
  mode,
  isSubmitting,
  localeCatalog,
  localeMenuOpen,
  onLocaleMenuOpenChange,
  onToggleLocale,
}: TenantBasicFieldsProps) {
  const { register, watch, setValue, formState } = form
  const { errors } = formState

  return (
    <Card>
      <CardHeader>
        <CardTitle>Basic Information</CardTitle>
        <CardDescription>
          Define the tenant name, slug, status, and available locale options
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-4'>
        <div className='grid grid-cols-1 md:grid-cols-2 gap-4'>
          <FormField label='Tenant Name' htmlFor='name' error={errors.name}>
            <Input
              {...register('name')}
              id='name'
              placeholder='e.g., Acme Corp, My Project'
              disabled={isSubmitting}
            />
          </FormField>

          <FormField
            label='Slug'
            htmlFor='slug'
            error={errors.slug}
            hint={<>Used in API endpoints: /api/tenants/{watch('slug')}</>}
          >
            <Input
              {...register('slug')}
              id='slug'
              placeholder='Auto-generated from name'
              disabled={isSubmitting || mode === 'edit'}
            />
          </FormField>
        </div>

        <FormField label='Status' htmlFor='status' error={errors.status}>
          <Select
            value={watch('status')}
            onValueChange={(value) => setValue('status', value as TenantStatus)}
            disabled={isSubmitting}
          >
            <SelectTrigger id='status'>
              <SelectValue placeholder='Select status' />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value='pending'>Pending</SelectItem>
              <SelectItem value='active'>Active</SelectItem>
              <SelectItem value='suspended'>Suspended (public reads only)</SelectItem>
              <SelectItem value='disabled'>Disabled</SelectItem>
            </SelectContent>
          </Select>
        </FormField>

        <FormField
          label='Target URL'
          htmlFor='targetUrl'
          error={errors.targetUrl}
          hint='Optional upstream target URL for tenant-specific routing.'
        >
          <Input
            {...register('targetUrl')}
            id='targetUrl'
            placeholder='https://origin.example.com'
            disabled={isSubmitting}
          />
        </FormField>

        <FormField
          label='CORS Origin'
          htmlFor='corsOrigin'
          error={errors.corsOrigin}
          hint='Optional allowed origin used for tenant preflight and CORS headers.'
        >
          <Input
            {...register('corsOrigin')}
            id='corsOrigin'
            placeholder='https://admin.example.com'
            disabled={isSubmitting}
          />
        </FormField>

        <FormField
          label='Media Upload Cap (MB)'
          htmlFor='mediaUploadMaxMb'
          error={errors.mediaUploadMaxMb}
          hint='Maximum original file payload accepted for this tenant. Default is 5 MB.'
        >
          <Input
            {...register('mediaUploadMaxMb', { valueAsNumber: true })}
            id='mediaUploadMaxMb'
            type='number'
            min={1}
            step={1}
            disabled={isSubmitting}
          />
        </FormField>

        <FormField
          label='Image Resize Cap (px)'
          htmlFor='mediaUploadMaxDimension'
          error={errors.mediaUploadMaxDimension}
          hint='Longest image edge after upload optimization. Default is 2048 px.'
        >
          <Input
            {...register('mediaUploadMaxDimension', { valueAsNumber: true })}
            id='mediaUploadMaxDimension'
            type='number'
            min={1}
            step={1}
            disabled={isSubmitting}
          />
        </FormField>

        <FormField
          label='Allowed File Types'
          htmlFor='mediaAllowedMimeTypesText'
          error={errors.mediaAllowedMimeTypesText}
          hint='One MIME type per line. Safe wildcards: image/*, audio/*, video/*.'
          className='space-y-2 md:col-span-2'
        >
          <Textarea
            {...register('mediaAllowedMimeTypesText')}
            id='mediaAllowedMimeTypesText'
            rows={8}
            disabled={isSubmitting}
          />
        </FormField>

        <LocaleCatalogField
          selectedLocales={localeCatalog}
          error={errors.localeCatalog}
          open={localeMenuOpen}
          onOpenChange={onLocaleMenuOpenChange}
          onToggleLocale={onToggleLocale}
          disabled={isSubmitting}
        />
      </CardContent>
    </Card>
  )
}

type TenantUserManagementCardProps = {
  tenant: TenantDetail
  addUserForm: UseFormReturn<AddUserFormValues>
  showAddUser: boolean
  isAddingUser: boolean
  onToggleAddUser: () => void
  onCancelAddUser: () => void
  onAddUser: (data: AddUserFormValues) => Promise<void>
  onRemoveUser: (userId: string) => void
  onRoleChange: (userId: string, role: TenantUserRole) => void
}

function TenantUserManagementCard({
  tenant,
  addUserForm,
  showAddUser,
  isAddingUser,
  onToggleAddUser,
  onCancelAddUser,
  onAddUser,
  onRemoveUser,
  onRoleChange,
}: TenantUserManagementCardProps) {
  return (
    <Card>
      <CardHeader>
        <div className='flex items-center justify-between'>
          <div>
            <CardTitle>User Management</CardTitle>
            <CardDescription>Manage users who have access to this tenant</CardDescription>
          </div>
          <Button type='button' variant='outline' size='sm' onClick={onToggleAddUser}>
            <UserPlus className='mr-2 size-4' />
            Add User
          </Button>
        </div>
      </CardHeader>
      <CardContent className='space-y-4'>
        {showAddUser && (
          <div className='rounded-md border p-4 space-y-4'>
            <div className='grid grid-cols-1 md:grid-cols-2 gap-4'>
              <div className='space-y-2'>
                <Label htmlFor='userId'>User ID or Email</Label>
                <Input
                  {...addUserForm.register('userId')}
                  id='userId'
                  placeholder='user@example.com'
                />
              </div>
              <div className='space-y-2'>
                <Label htmlFor='role'>Role</Label>
                <Select
                  value={addUserForm.watch('role')}
                  onValueChange={(value) =>
                    addUserForm.setValue('role', value as AddUserFormValues['role'])
                  }
                >
                  <SelectTrigger id='role'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='owner'>Owner</SelectItem>
                    <SelectItem value='admin'>Admin</SelectItem>
                    <SelectItem value='member'>Member</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className='flex justify-end gap-2'>
              <Button type='button' variant='outline' size='sm' onClick={onCancelAddUser}>
                Cancel
              </Button>
              <Button
                type='button'
                size='sm'
                onClick={addUserForm.handleSubmit(onAddUser)}
                disabled={isAddingUser}
              >
                Add User
              </Button>
            </div>
          </div>
        )}

        <div className='rounded-md border'>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Email</TableHead>
                <TableHead>Role</TableHead>
                <TableHead className='text-right'>Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {tenant.users.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={4} className='text-center text-muted-foreground'>
                    No users assigned to this tenant yet.
                  </TableCell>
                </TableRow>
              ) : (
                tenant.users.map((tenantUser) => (
                  <TenantUserRow
                    key={tenantUser.id}
                    tenantUser={tenantUser}
                    onRemoveUser={onRemoveUser}
                    onRoleChange={onRoleChange}
                  />
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  )
}

function TenantUserRow({
  tenantUser,
  onRemoveUser,
  onRoleChange,
}: {
  tenantUser: TenantDetail['users'][number]
  onRemoveUser: (userId: string) => void
  onRoleChange: (userId: string, role: TenantUserRole) => void
}) {
  return (
    <TableRow>
      <TableCell className='font-medium'>{tenantUser.name}</TableCell>
      <TableCell>{tenantUser.email}</TableCell>
      <TableCell>
        <Select
          value={tenantUser.role}
          onValueChange={(value) => onRoleChange(tenantUser.id, value as TenantUserRole)}
        >
          <SelectTrigger className='h-8 w-28'>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TENANT_USER_ROLES.map((role) => (
              <SelectItem key={role} value={role}>
                {roleLabel(role)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </TableCell>
      <TableCell className='text-right'>
        <Button
          type='button'
          variant='ghost'
          size='sm'
          onClick={() => onRemoveUser(tenantUser.id)}
        >
          <Trash2 className='size-4 text-red-600' />
        </Button>
      </TableCell>
    </TableRow>
  )
}

function roleLabel(role: TenantUserRole): string {
  return role.charAt(0).toUpperCase() + role.slice(1)
}

type TenantDangerZoneProps = {
  isDeleting: boolean
  onDelete: () => void
}

function TenantDangerZone({ isDeleting, onDelete }: TenantDangerZoneProps) {
  return (
    <Card className='border-red-200'>
      <CardHeader>
        <CardTitle className='text-red-600'>Danger Zone</CardTitle>
        <CardDescription>
          Permanently delete this tenant and all its associated data.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Button type='button' variant='destructive' onClick={onDelete} disabled={isDeleting}>
          {isDeleting ? 'Deleting...' : 'Delete Tenant'}
        </Button>
      </CardContent>
    </Card>
  )
}

type TenantFormActionsProps = {
  mode: TenantFormProps['mode']
  isSubmitting: boolean
  onCancel: () => void
}

function TenantFormActions({ mode, isSubmitting, onCancel }: TenantFormActionsProps) {
  return (
    <div className='flex justify-end gap-3'>
      <Button type='button' variant='outline' onClick={onCancel} disabled={isSubmitting}>
        Cancel
      </Button>
      <Button type='submit' disabled={isSubmitting}>
        {getSubmitLabel(mode, isSubmitting)}
      </Button>
    </div>
  )
}

type RemoveUserConfirmDialogProps = {
  userId: string | null
  onClose: () => void
  onConfirm: (userId: string) => Promise<void>
}

function RemoveUserConfirmDialog({ userId, onClose, onConfirm }: RemoveUserConfirmDialogProps) {
  return (
    <AlertDialog open={!!userId} onOpenChange={onClose}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove User</AlertDialogTitle>
          <AlertDialogDescription>
            Are you sure you want to remove this user from the tenant? They will lose access to all
            tenant resources.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => userId && onConfirm(userId)}
            className='bg-red-600 hover:bg-red-700'
          >
            Remove
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

type DeleteTenantConfirmDialogProps = {
  open: boolean
  tenantName?: string
  onOpenChange: (open: boolean) => void
  onConfirm: () => Promise<void>
}

function DeleteTenantConfirmDialog({
  open,
  tenantName,
  onOpenChange,
  onConfirm,
}: DeleteTenantConfirmDialogProps) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete Tenant</AlertDialogTitle>
          <AlertDialogDescription>
            Are you sure you want to permanently delete &quot;{tenantName}&quot;? This action cannot
            be undone. All tenant data, users, and resources will be removed.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm} className='bg-red-600 hover:bg-red-700'>
            Delete Permanently
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export function TenantForm({ tenant, mode }: TenantFormProps) {
  const navigate = useNavigate()
  const createMutation = useCreateTenant()
  const updateMutation = useUpdateTenant()
  const deleteMutation = useDeleteTenant()
  const addUserMutation = useAddTenantUser()
  const removeUserMutation = useRemoveTenantUser()
  const updateRoleMutation = useUpdateTenantUserRole()

  const [showAddUser, setShowAddUser] = useState(false)
  const [userToRemove, setUserToRemove] = useState<string | null>(null)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [localeMenuOpen, setLocaleMenuOpen] = useState(false)

  const form = useForm<TenantFormValues>({
    resolver: zodResolver(tenantFormSchema),
    defaultValues: buildFormDefaultValues(tenant),
  })

  const addUserForm = useForm<AddUserFormValues>({
    resolver: zodResolver(addUserFormSchema),
    defaultValues: {
      userId: '',
      role: 'member',
    },
  })

  const { handleSubmit, watch, setValue, formState } = form
  const { isSubmitting } = formState

  const name = watch('name')
  const localeCatalog = watch('localeCatalog')
  useEffect(() => {
    if (mode === 'create' && name) {
      setValue('slug', slugify(name))
    }
  }, [name, mode, setValue])

  const onSubmit = async (data: TenantFormValues) => {
    try {
      if (mode === 'create') {
        await createMutation.mutateAsync(buildTenantPayload(data))
        toast.success('Tenant created successfully')
      } else if (tenant) {
        await updateMutation.mutateAsync({
          slug: tenant.slug,
          input: buildTenantPayload(data, data.status),
        })
        toast.success('Tenant updated successfully')
      }
      triggerSyncIfOnline('Failed to trigger sync after tenant submit:')
      navigate({ to: '/admin/tenants' })
    } catch (error) {
      logger.error('Form submission error:', error)
      toast.error('Failed to save tenant')
    }
  }

  const onAddUser = async (data: AddUserFormValues) => {
    if (!tenant) return

    try {
      await addUserMutation.mutateAsync({ slug: tenant.slug, input: data })
      triggerSyncIfOnline('Failed to trigger sync after tenant user add:')
      toast.success('User added to tenant')
      addUserForm.reset()
      setShowAddUser(false)
    } catch (error) {
      logger.error('Add user error:', error)
      toast.error('Failed to add user')
    }
  }

  const handleRemoveUser = async (userId: string) => {
    if (!tenant) return

    try {
      await removeUserMutation.mutateAsync({ slug: tenant.slug, userId })
      triggerSyncIfOnline('Failed to trigger sync after tenant user removal:')
      toast.success('User removed from tenant')
      setUserToRemove(null)
    } catch (error) {
      logger.error('Remove user error:', error)
      toast.error('Failed to remove user')
    }
  }

  const handleDeleteTenant = async () => {
    if (!tenant) return

    try {
      await deleteMutation.mutateAsync(tenant.slug)
      toast.success('Tenant deleted successfully')
      navigate({ to: '/admin/tenants' })
    } catch (error) {
      logger.error('Delete tenant error:', error)
      toast.error('Failed to delete tenant')
    } finally {
      setShowDeleteConfirm(false)
    }
  }

  const handleUpdateUserRole = async (userId: string, newRole: TenantUserRole) => {
    if (!tenant) return

    try {
      await updateRoleMutation.mutateAsync({ slug: tenant.slug, userId, role: newRole })
      toast.success('User role updated')
    } catch (error) {
      logger.error('Update user role error:', error)
      toast.error('Failed to update user role')
    }
  }

  const toggleLocale = (locale: string) => {
    setValue('localeCatalog', toggleLocaleValue(localeCatalog, locale), {
      shouldValidate: true,
      shouldDirty: true,
    })
  }

  return (
    <>
      <form onSubmit={handleSubmit(onSubmit)} className='space-y-6'>
        <TenantBasicFields
          form={form}
          mode={mode}
          isSubmitting={isSubmitting}
          localeCatalog={localeCatalog}
          localeMenuOpen={localeMenuOpen}
          onLocaleMenuOpenChange={setLocaleMenuOpen}
          onToggleLocale={toggleLocale}
        />

        {mode === 'edit' && tenant && (
          <TenantUserManagementCard
            tenant={tenant}
            addUserForm={addUserForm}
            showAddUser={showAddUser}
            isAddingUser={addUserMutation.isPending}
            onToggleAddUser={() => setShowAddUser(!showAddUser)}
            onCancelAddUser={() => setShowAddUser(false)}
            onAddUser={onAddUser}
            onRemoveUser={setUserToRemove}
            onRoleChange={handleUpdateUserRole}
          />
        )}

        {mode === 'edit' && tenant && (
          <TenantDangerZone
            isDeleting={deleteMutation.isPending}
            onDelete={() => setShowDeleteConfirm(true)}
          />
        )}

        <TenantFormActions
          mode={mode}
          isSubmitting={isSubmitting}
          onCancel={() => navigate({ to: '/admin/tenants' })}
        />
      </form>

      {/* Remove User Confirmation Dialog */}
      <RemoveUserConfirmDialog
        userId={userToRemove}
        onClose={() => setUserToRemove(null)}
        onConfirm={handleRemoveUser}
      />

      {/* Delete Tenant Confirmation Dialog */}
      <DeleteTenantConfirmDialog
        open={showDeleteConfirm}
        tenantName={tenant?.name}
        onOpenChange={setShowDeleteConfirm}
        onConfirm={handleDeleteTenant}
      />
    </>
  )
}
