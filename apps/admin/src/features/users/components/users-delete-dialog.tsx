'use client'

import { AlertTriangle } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { edenDelete } from '@/lib/eden-client'
import type { User } from '../data/schema'

type UserDeleteDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  currentRow: User
  tenantSlug?: string
}

export function UsersDeleteDialog({
  open,
  onOpenChange,
  currentRow,
  tenantSlug,
}: UserDeleteDialogProps) {
  const [value, setValue] = useState('')
  const [isDeleting, setIsDeleting] = useState(false)

  const handleDelete = async () => {
    if (value.trim() !== currentRow.username) return
    if (!tenantSlug) {
      toast.error('Delete is only available in tenant context')
      return
    }

    setIsDeleting(true)
    try {
      await edenDelete(`/admin/tenants/${tenantSlug}/users/${currentRow.id}`)
      toast.success('User removed from tenant')
    } catch {
      toast.error('Failed to remove user')
      return
    } finally {
      setIsDeleting(false)
    }
    onOpenChange(false)
  }

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      handleConfirm={() => void handleDelete()}
      disabled={value.trim() !== currentRow.username}
      title={
        <span className='text-destructive'>
          <AlertTriangle className='me-1 inline-block stroke-destructive' size={18} /> Delete User
        </span>
      }
      desc={
        <div className='space-y-4'>
          <p className='mb-2'>
            Are you sure you want to delete <span className='font-bold'>{currentRow.username}</span>
            ?
            <br />
            This action will permanently remove the user with the role of{' '}
            <span className='font-bold'>{currentRow.role.toUpperCase()}</span> from the system. This
            cannot be undone.
          </p>

          <Label className='my-2'>
            Username:
            <Input
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder='Enter username to confirm deletion.'
            />
          </Label>

          <Alert variant='destructive'>
            <AlertTitle>Warning!</AlertTitle>
            <AlertDescription>
              Please be careful, this operation can not be rolled back.
            </AlertDescription>
          </Alert>
        </div>
      }
      confirmText='Delete'
      isLoading={isDeleting}
      destructive
    />
  )
}
