import { LogInIcon } from 'lucide-react'
import { toast } from 'sonner'
import { create } from 'zustand'
import { Button } from '@/ui/kit'
import { Dialog, Tooltip } from '@/ui/overlay'
import { SignInForm } from './sign-in'

const ENDING_SECONDS = 1800

export const useRelogin = create<{
  open: boolean
  setOpen: (open: boolean) => void
}>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}))

export function ReloginButton({ session }: { session: number | null }) {
  const setOpen = useRelogin((s) => s.setOpen)
  const ending = session !== null && session < ENDING_SECONDS
  return (
    <Tooltip content="Sign in again for a fresh BRAIN Session">
      <Button
        size="sm"
        variant={ending ? 'primary' : 'secondary'}
        className="max-lg:hidden"
        onClick={() => setOpen(true)}
      >
        <LogInIcon />
        Relogin
      </Button>
    </Tooltip>
  )
}

export function ReloginDialog({ storedEmail }: { storedEmail: string | null }) {
  const { open, setOpen } = useRelogin()
  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      title="Relogin to BRAIN"
      description="A fresh BRAIN Session starts its timer over. The one running now carries on until the new one is in."
    >
      <SignInForm
        storedEmail={storedEmail}
        autoStart
        className="flex flex-col gap-5"
        onSignedIn={() => {
          setOpen(false)
          toast.success('BRAIN Session renewed')
        }}
      />
    </Dialog>
  )
}
