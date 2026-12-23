import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { ListPlusIcon, PlayIcon } from 'lucide-react'
import { useId } from 'react'
import { toast } from 'sonner'
import type { components } from '@/api/generated'
import { errorMessage } from '@/api/http'
import { labTasks } from '@/screens/tasks/api'
import { Button } from '@/ui/kit'
import { Tooltip } from '@/ui/overlay'

type AddedTask = components['schemas']['AddedTask']

class NotStarted extends Error {}

export function useAddTask(add: () => Promise<AddedTask>) {
  return useAddTasks(async (run) => {
    const task = await add()
    if (run) {
      try {
        await labTasks.run(task.id)
      } catch (error) {
        throw new NotStarted(errorMessage(error))
      }
    }
    return [task]
  })
}

export function useAddTasks(add: (run: boolean) => Promise<AddedTask[]>) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const openTasks = { label: 'Open Tasks', onClick: () => void navigate({ to: '/tasks' }) }
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['lab-tasks'] })
    void queryClient.invalidateQueries({ queryKey: ['today'] })
  }
  return useMutation({
    mutationFn: add,
    onSuccess: (tasks, run) => {
      refresh()
      if (tasks.length > 1) {
        toast.success(run ? `${tasks.length} tasks queued` : `Added ${tasks.length} tasks`, {
          description: run
            ? 'Each template starts as soon as its cores are free. Follow the results in Tasks.'
            : 'Start the templates from Tasks when you’re ready.',
          action: openTasks,
        })
        return
      }
      toast.success(run ? 'Task Started' : 'Added to Tasks', {
        description: run
          ? 'It runs as soon as its cores are free. Follow it in Tasks.'
          : "Not started yet. Press Run on it in Tasks when you're ready.",
        action: openTasks,
      })
    },
    onError: (error) => {
      if (error instanceof NotStarted) {
        refresh()
        toast.error('Added to Tasks, but it did not start', {
          description: `${error.message} Start it from Tasks.`,
          action: openTasks,
        })
        return
      }
      toast.error('The task was not added', { description: errorMessage(error) })
    },
  })
}

export function AddTaskButtons({
  add,
  disabled,
  blocked,
  describedBy,
  multiple = false,
}: {
  add: ReturnType<typeof useAddTask>
  disabled: boolean
  blocked?: string | null | undefined
  describedBy?: string | undefined
  multiple?: boolean
}) {
  const running = add.isPending && add.variables
  const adding = add.isPending && !add.variables
  const reason = useId()
  const why = disabled && blocked
  const described = why ? reason : describedBy
  return (
    <div className="flex flex-wrap items-center gap-2">
      {why && (
        <span id={reason} className="text-body-compact text-ink-subtle">
          {why}
        </span>
      )}
      <Tooltip
        content={
          multiple
            ? 'Save one task per template without starting them.'
            : "Saves it to Tasks without starting it. Run it from there when you're ready."
        }
      >
        <Button
          disabled={disabled || running}
          loading={adding}
          aria-describedby={described}
          onClick={() => add.mutate(false)}
        >
          <ListPlusIcon />
          Add to Tasks
        </Button>
      </Tooltip>
      <Tooltip
        content={
          multiple
            ? 'Start each template as soon as its cores are free.'
            : 'Adds it to Tasks and starts it as soon as its cores are free.'
        }
      >
        <Button
          variant="primary"
          disabled={disabled || adding}
          loading={running}
          aria-describedby={described}
          onClick={() => add.mutate(true)}
        >
          <PlayIcon />
          {multiple ? 'Run Templates' : 'Run Now'}
        </Button>
      </Tooltip>
    </div>
  )
}
