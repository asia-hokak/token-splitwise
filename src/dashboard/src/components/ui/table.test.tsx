import { render, screen } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'

describe('Table', () => {
  test('header and body cells share the 40px row height', () => {
    render(
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell>Ana</TableCell>
          </TableRow>
        </TableBody>
      </Table>
    )

    expect(screen.getByRole('columnheader').className).toContain('h-10')
    expect(screen.getByRole('cell').className.split(' ')).toContain('h-10')
  })
})
