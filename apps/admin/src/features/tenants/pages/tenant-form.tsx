import { zodResolver } from '@hookform/resolvers/zod'
import { useNavigate } from '@tanstack/react-router'
import { CheckIcon, ChevronsUpDown, Trash2, UserPlus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from 'zod'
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
import { cn } from '@/lib/utils'
import { triggerSync } from '@/features/sync/sync-scheduler'
import {
  type TenantDetail,
  useAddTenantUser,
  useCreateTenant,
  useRemoveTenantUser,
  useUpdateTenant,
} from '../api'

/**
 * Generate a URL-safe slug from a string
 */
function slugify(str: string): string {
  return str
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '') // Remove special chars
    .replace(/[\s_-]+/g, '-') // Replace spaces/underscores with hyphens
    .replace(/^-+|-+$/g, '') // Remove leading/trailing hyphens
}

const tenantFormSchema = z.object({
  name: z.string().min(1, 'Tenant name is required'),
  slug: z
    .string()
    .min(1, 'Slug is required')
    .regex(/^[a-z0-9-]+$/, 'Slug must contain only lowercase letters, numbers, and hyphens'),
  status: z.enum(['active', 'suspended']),
  localeCatalog: z.array(z.string().min(1, 'Locale code cannot be empty')).min(1),
  targetUrl: z.string().url('Target URL must be a valid URL').optional().or(z.literal('')),
  corsOrigin: z.string().url('CORS origin must be a valid URL').optional().or(z.literal('')),
})

export type TenantFormValues = z.infer<typeof tenantFormSchema>

const addUserFormSchema = z.object({
  userId: z.string().min(1, 'User ID is required'),
  role: z.string().min(1, 'Role is required'),
})

type AddUserFormValues = z.infer<typeof addUserFormSchema>

type TenantFormProps = {
  tenant?: TenantDetail
  mode: 'create' | 'edit'
}

const localeOptions = [
  { value: 'en', label: 'English (en)' },
  { value: 'en-US', label: 'English (United States) (en-US)' },
  { value: 'en-GB', label: 'English (United Kingdom) (en-GB)' },
  { value: 'fr', label: 'French (fr)' },
  { value: 'de', label: 'German (de)' },
  { value: 'es', label: 'Spanish (es)' },
  { value: 'it', label: 'Italian (it)' },
  { value: 'pt', label: 'Portuguese (pt)' },
  { value: 'ja', label: 'Japanese (ja)' },
  { value: 'ko', label: 'Korean (ko)' },
  { value: 'zh-CN', label: 'Chinese Simplified (zh-CN)' },
  { value: 'zh-TW', label: 'Chinese Traditional (zh-TW)' },
] as const

export function TenantForm({ tenant, mode }: TenantFormProps) {
  const navigate = useNavigate()
  const createMutation = useCreateTenant()
  const updateMutation = useUpdateTenant()
  const addUserMutation = useAddTenantUser()
  const removeUserMutation = useRemoveTenantUser()

  const [showAddUser, setShowAddUser] = useState(false)
  const [userToRemove, setUserToRemove] = useState<string | null>(null)
  const [localeMenuOpen, setLocaleMenuOpen] = useState(false)

  const form = useForm<TenantFormValues>({
    resolver: zodResolver(tenantFormSchema),
    defaultValues: tenant
      ? {
          name: tenant.name,
          slug: tenant.slug,
          status: tenant.status,
          localeCatalog: tenant.localeCatalog?.length ? tenant.localeCatalog : ['en'],
          targetUrl: tenant.targetUrl ?? '',
          corsOrigin: tenant.corsOrigin ?? '',
        }
      : {
          name: '',
          slug: '',
          status: 'active',
          localeCatalog: ['en'],
          targetUrl: '',
          corsOrigin: '',
        },
  })

  const addUserForm = useForm<AddUserFormValues>({
    resolver: zodResolver(addUserFormSchema),
    defaultValues: {
      userId: '',
      role: 'editor',
    },
  })

  const { register, handleSubmit, watch, setValue, formState } = form
  const { errors, isSubmitting } = formState

  // Auto-generate slug from name
  const name = watch('name')
  useEffect(() => {
    if (mode === 'create' && name) {
      setValue('slug', slugify(name))
    }
  }, [name, mode, setValue])

  const onSubmit = async (data: TenantFormValues) => {
    try {
      if (mode === 'create') {
        await createMutation.mutateAsync({
          name: data.name,
          slug: data.slug,
          localeCatalog: data.localeCatalog,
          targetUrl: data.targetUrl || undefined,
          corsOrigin: data.corsOrigin || undefined,
        })
        toast.success('Tenant created successfully')
      } else if (tenant) {
        await updateMutation.mutateAsync({
          slug: tenant.slug,
          input: {
            name: data.name,
            slug: data.slug,
            status: data.status,
            localeCatalog: data.localeCatalog,
            targetUrl: data.targetUrl || undefined,
            corsOrigin: data.corsOrigin || undefined,
          },
        })
        toast.success('Tenant updated successfully')
      }
      if (navigator.onLine) {
        void triggerSync().catch((syncError) => {
          console.error('Failed to trigger sync after tenant submit:', syncError)
        })
      }
      navigate({ to: '/admin/tenants' })
    } catch (error) {
      console.error('Form submission error:', error)
      toast.error('Failed to save tenant')
    }
  }

  const onAddUser = async (data: AddUserFormValues) => {
    if (!tenant) return

    try {
      await addUserMutation.mutateAsync({
        slug: tenant.slug,
        input: data,
      })
      if (navigator.onLine) {
        void triggerSync().catch((syncError) => {
          console.error('Failed to trigger sync after tenant user add:', syncError)
        })
      }
      toast.success('User added to tenant')
      addUserForm.reset()
      setShowAddUser(false)
    } catch (error) {
      console.error('Add user error:', error)
      toast.error('Failed to add user')
    }
  }

  const handleRemoveUser = async (userId: string) => {
    if (!tenant) return

    try {
      await removeUserMutation.mutateAsync({
        slug: tenant.slug,
        userId,
      })
      if (navigator.onLine) {
        void triggerSync().catch((syncError) => {
          console.error('Failed to trigger sync after tenant user removal:', syncError)
        })
      }
      toast.success('User removed from tenant')
      setUserToRemove(null)
    } catch (error) {
      console.error('Remove user error:', error)
      toast.error('Failed to remove user')
    }
  }

  return (
    <>
      <form onSubmit={handleSubmit(onSubmit)} className='space-y-6'>
        <Card>
          <CardHeader>
            <CardTitle>Basic Information</CardTitle>
            <CardDescription>
              Define the tenant name, slug, status, and available locale options
            </CardDescription>
          </CardHeader>
          <CardContent className='space-y-4'>
            <div className='grid grid-cols-1 md:grid-cols-2 gap-4'>
              <div className='space-y-2'>
                <Label htmlFor='name'>Tenant Name</Label>
                <Input
                  {...register('name')}
                  id='name'
                  placeholder='e.g., Acme Corp, My Project'
                  disabled={isSubmitting}
                />
                {errors.name && <p className='text-sm text-red-600'>{errors.name.message}</p>}
              </div>

              <div className='space-y-2'>
                <Label htmlFor='slug'>Slug</Label>
                <Input
                  {...register('slug')}
                  id='slug'
                  placeholder='Auto-generated from name'
                  disabled={isSubmitting || mode === 'edit'}
                />
                {errors.slug && <p className='text-sm text-red-600'>{errors.slug.message}</p>}
                <p className='text-xs text-muted-foreground'>
                  Used in API endpoints: /api/tenants/{watch('slug')}
                </p>
              </div>
            </div>

            <div className='space-y-2'>
              <Label htmlFor='status'>Status</Label>
              <Select
                value={watch('status')}
                onValueChange={(value) => setValue('status', value as 'active' | 'suspended')}
                disabled={isSubmitting}
              >
                <SelectTrigger id='status'>
                  <SelectValue placeholder='Select status' />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value='active'>Active</SelectItem>
                  <SelectItem value='suspended'>Suspended</SelectItem>
                </SelectContent>
              </Select>
              {errors.status && <p className='text-sm text-red-600'>{errors.status.message}</p>}
            </div>

            <div className='space-y-2'>
              <Label htmlFor='targetUrl'>Target URL</Label>
              <Input
                {...register('targetUrl')}
                id='targetUrl'
                placeholder='https://origin.example.com'
                disabled={isSubmitting}
              />
              {errors.targetUrl && (
                <p className='text-sm text-red-600'>{errors.targetUrl.message}</p>
              )}
              <p className='text-xs text-muted-foreground'>
                Optional upstream target URL for tenant-specific routing.
              </p>
            </div>

            <div className='space-y-2'>
              <Label htmlFor='corsOrigin'>CORS Origin</Label>
              <Input
                {...register('corsOrigin')}
                id='corsOrigin'
                placeholder='https://admin.example.com'
                disabled={isSubmitting}
              />
              {errors.corsOrigin && (
                <p className='text-sm text-red-600'>{errors.corsOrigin.message}</p>
              )}
              <p className='text-xs text-muted-foreground'>
                Optional allowed origin used for tenant preflight and CORS headers.
              </p>
            </div>

            <div className='space-y-2'>
              <Label htmlFor='localeCatalog'>Locale Catalog</Label>
              <Popover open={localeMenuOpen} onOpenChange={setLocaleMenuOpen}>
                <PopoverTrigger asChild>
                  <Button
                    id='localeCatalog'
                    type='button'
                    variant='outline'
                    role='combobox'
                    aria-expanded={localeMenuOpen}
                    className='w-full justify-between'
                    disabled={isSubmitting}
                  >
                    {watch('localeCatalog').length > 0
                      ? watch('localeCatalog').join(', ')
                      : 'Select locales...'}
                    <ChevronsUpDown className='ml-2 size-4 shrink-0 opacity-50' />
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  className='w-[var(--radix-popover-trigger-width)] p-0'
                  align='start'
                >
                  <Command>
                    <CommandInput placeholder='Filter locales...' />
                    <CommandList>
                      <CommandEmpty>No locale found.</CommandEmpty>
                      <CommandGroup>
                        {localeOptions.map((option) => {
                          const selectedLocales = watch('localeCatalog')
                          const isSelected = selectedLocales.includes(option.value)

                          return (
                            <CommandItem
                              key={option.value}
                              value={option.label}
                              onSelect={() => {
                                const nextValues = isSelected
                                  ? selectedLocales.filter((locale) => locale !== option.value)
                                  : [...selectedLocales, option.value]

                                setValue(
                                  'localeCatalog',
                                  nextValues.length > 0 ? nextValues : ['en'],
                                  {
                                    shouldValidate: true,
                                    shouldDirty: true,
                                  }
                                )
                              }}
                            >
                              <CheckIcon
                                className={cn(
                                  'mr-2 size-4',
                                  isSelected ? 'opacity-100' : 'opacity-0'
                                )}
                              />
                              {option.label}
                            </CommandItem>
                          )
                        })}
                      </CommandGroup>
                    </CommandList>
                  </Command>
                </PopoverContent>
              </Popover>
              <p className='text-xs text-muted-foreground'>
                Select one or more locales. Use the filter input to quickly find locale codes.
              </p>
              {errors.localeCatalog && (
                <p className='text-sm text-red-600'>{errors.localeCatalog.message}</p>
              )}
            </div>
          </CardContent>
        </Card>

        {mode === 'edit' && tenant && (
          <Card>
            <CardHeader>
              <div className='flex items-center justify-between'>
                <div>
                  <CardTitle>User Management</CardTitle>
                  <CardDescription>Manage users who have access to this tenant</CardDescription>
                </div>
                <Button
                  type='button'
                  variant='outline'
                  size='sm'
                  onClick={() => setShowAddUser(!showAddUser)}
                >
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
                        onValueChange={(value) => addUserForm.setValue('role', value)}
                      >
                        <SelectTrigger id='role'>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value='admin'>Admin</SelectItem>
                          <SelectItem value='editor'>Editor</SelectItem>
                          <SelectItem value='viewer'>Viewer</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <div className='flex justify-end gap-2'>
                    <Button
                      type='button'
                      variant='outline'
                      size='sm'
                      onClick={() => setShowAddUser(false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      type='button'
                      size='sm'
                      onClick={addUserForm.handleSubmit(onAddUser)}
                      disabled={addUserMutation.isPending}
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
                      tenant.users.map((user) => (
                        <TableRow key={user.id}>
                          <TableCell className='font-medium'>{user.name}</TableCell>
                          <TableCell>{user.email}</TableCell>
                          <TableCell>
                            <code className='rounded bg-muted px-2 py-1 text-xs'>{user.role}</code>
                          </TableCell>
                          <TableCell className='text-right'>
                            <Button
                              type='button'
                              variant='ghost'
                              size='sm'
                              onClick={() => setUserToRemove(user.id)}
                            >
                              <Trash2 className='size-4 text-red-600' />
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>
        )}

        <div className='flex justify-end gap-3'>
          <Button
            type='button'
            variant='outline'
            onClick={() => navigate({ to: '/admin/tenants' })}
            disabled={isSubmitting}
          >
            Cancel
          </Button>
          <Button type='submit' disabled={isSubmitting}>
            {isSubmitting ? 'Saving...' : mode === 'create' ? 'Create Tenant' : 'Update Tenant'}
          </Button>
        </div>
      </form>

      {/* Remove User Confirmation Dialog */}
      <AlertDialog open={!!userToRemove} onOpenChange={() => setUserToRemove(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove User</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to remove this user from the tenant? They will lose access to
              all tenant resources.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => userToRemove && handleRemoveUser(userToRemove)}
              className='bg-red-600 hover:bg-red-700'
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
