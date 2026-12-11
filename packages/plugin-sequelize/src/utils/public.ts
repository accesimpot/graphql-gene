import {
  GraphQLError,
  getNamedType,
  type GraphQLNamedType,
  type GraphQLResolveInfo,
  type SelectionSetNode,
} from 'graphql'
import {
  getGloballyExtendedTypes,
  isEmptyObject,
  isObject,
  isRegisteredPolymorphicAbstractType,
  normalizeFieldConfig,
  LIMIT_ARG_DEFAULT,
  QUERY_ORDER_VALUES,
  SKIP_ARG_DEFAULT,
  type ValidGraphqlType,
} from 'graphql-gene'
import type { GeneContext } from 'graphql-gene/context'
import {
  lookahead,
  lookDeeper,
  type UntilHandlerDetails,
  type NextHandlerDetails,
  type NextFragmentHandlerDetails,
} from 'graphql-lookahead'
import type { OrderItem } from 'sequelize'
import type { Model } from 'sequelize-typescript'
import type { DefaultResolverIncludeOptions, GeneSequelizeWhereOptions } from '../types'
import { populateWhereOptions, type PopulateWhereOptionsContext } from './internal'
import {
  GENE_ASSOCIATION_LIST_ITEMS_FIELD,
  getGeneAssociationListWrapperMeta,
  isGeneAssociationListWrapperAssociation,
} from './associationListRegistry'
import {
  isAssociationListWrapperOutputType,
  scanAssociationWrapperFacets,
} from './associationListWrapperShape'
import { isMarkedAsAssociation } from './associationMap'
import { markGeneHydrationInclude } from './includePostProcess'
import { getAttributeByModelName } from './polymorphic'
import { isModelStatic, isSafeArray } from './guards'

export * from './polymorphic'
export { markFieldAsAssociation, isMarkedAsAssociation } from './associationMap'

/**
 * Frames the current Sequelize include object when traversing synthetic wrapper facets so
 * lookahead state stays distinct from ORM include shapes.
 */
const GENE_ASSOCIATION_INCLUDE_FRAME_KEY = '__geneAssociationIncludeFrame'

function unwrapAssociationIncludeFrame(state: unknown): DefaultResolverIncludeOptions {
  if (
    isObject(state) &&
    GENE_ASSOCIATION_INCLUDE_FRAME_KEY in state &&
    isObject((state as Record<string, unknown>)[GENE_ASSOCIATION_INCLUDE_FRAME_KEY])
  ) {
    return (state as Record<string, DefaultResolverIncludeOptions>)[
      GENE_ASSOCIATION_INCLUDE_FRAME_KEY
    ]
  }
  return state as DefaultResolverIncludeOptions
}

function frameAssociationInclude(
  include: DefaultResolverIncludeOptions
): DefaultResolverIncludeOptions {
  return {
    [GENE_ASSOCIATION_INCLUDE_FRAME_KEY]: include,
  } as unknown as DefaultResolverIncludeOptions
}

const QUERY_TYPE = 'Query'
const MUTATION_TYPE = 'Mutation'

/**
 * True for sequelize-typescript model classes, whether or not they are registered
 * with a Sequelize instance yet. Registration is validated in `populateTypeDefs`.
 */
export function isSequelizeFieldConfig<T>(
  fieldConfigs: T
): fieldConfigs is T extends typeof Model ? T & Model : T {
  return isModelStatic(fieldConfigs)
}

function getTypeConfig(type: string) {
  const extendedTypes = getGloballyExtendedTypes()
  if (!(type in extendedTypes.geneConfig)) return

  return extendedTypes.geneConfig[type as keyof typeof extendedTypes.geneConfig]
}

function getFieldConfig(sourceType: string, field: string) {
  const extendedTypes = getGloballyExtendedTypes()
  if (!(sourceType in extendedTypes.config)) return

  const fieldConfigs = extendedTypes.config[sourceType as keyof typeof extendedTypes.config]
  if (!fieldConfigs) return

  if (field in fieldConfigs) return normalizeFieldConfig(fieldConfigs[field])
}

function makeHandleUntilFindOptions(context: GeneContext | undefined) {
  return function handleUntilFindOptions(
    options: UntilHandlerDetails<DefaultResolverIncludeOptions>
  ) {
    const rootState = unwrapAssociationIncludeFrame(options.state)
    const { sourceType, type, field } = options
    const typeConfig = getTypeConfig(type)
    const fieldConfig = getFieldConfig(sourceType, field)
    const detailsWithContext = { ...options, context }

    if (
      getGeneAssociationListWrapperMeta(sourceType) &&
      field === GENE_ASSOCIATION_LIST_ITEMS_FIELD
    ) {
      if (!typeConfig?.findOptions && !fieldConfig?.findOptions) return false

      return {
        afterAllSelections() {
          typeConfig?.findOptions?.(Object.assign(detailsWithContext, { findOptions: rootState }))
          fieldConfig?.findOptions?.(Object.assign(detailsWithContext, { findOptions: rootState }))
        },
      }
    }

    if (typeConfig?.findOptions || fieldConfig?.findOptions) {
      return {
        afterAllSelections() {
          if (typeConfig?.findOptions) {
            rootState.include = rootState.include || []
            const possibleState = rootState.include?.find(opt => opt.association === field)
            const nestedState = possibleState || markGeneHydrationInclude({ association: field })
            if (!possibleState) rootState.include.push(nestedState)

            typeConfig?.findOptions?.(
              Object.assign(detailsWithContext, { findOptions: nestedState })
            )
          }
          fieldConfig?.findOptions?.(Object.assign(detailsWithContext, { findOptions: rootState }))
        },
      }
    }
    return false
  }
}

export type GetQueryIncludeOptions = {
  /**
   * GraphQL resolver context forwarded to `findOptions` hooks.
   *
   * Callers must pass this themselves. The default resolver and association-list
   * item reload do so automatically; custom resolvers / directives that call
   * `getQueryInclude` or `getQueryIncludeOf` must pass `{ context }` or hooks see
   * `undefined`.
   */
  context?: GeneContext
}

function handleNextIncludeOptions(details: NextHandlerDetails<DefaultResolverIncludeOptions>) {
  const {
    state: rawState,
    sourceType,
    field,
    args,
    isList,
    nextSelectionSet,
    info,
    fieldDef,
  } = details
  const state = unwrapAssociationIncludeFrame(rawState)

  if (
    getGeneAssociationListWrapperMeta(sourceType) &&
    field === GENE_ASSOCIATION_LIST_ITEMS_FIELD
  ) {
    return frameAssociationInclude(state)
  }

  if (!isMarkedAsAssociation(sourceType, field)) return {}

  const namedReturn = getNamedType(fieldDef.type)

  if (isAssociationListWrapperOutputType(fieldDef.type)) {
    const { hasItems } = scanAssociationWrapperFacets(info, namedReturn.name, nextSelectionSet)
    if (!hasItems) return {}

    state.include = state.include || []
    let hydrationInclude = state.include.find(opt => opt.association === field)
    if (!hydrationInclude) {
      hydrationInclude = markGeneHydrationInclude({ association: field })
      state.include.push(hydrationInclude)
    }

    return hydrationInclude
  }

  const include = getFieldIncludeOptions({
    association: field,
    args,
    isList,
  })

  state.include = state.include || []
  state.include.push(include)

  return include
}

function handleNextFragmentIncludeOptions(
  details: NextFragmentHandlerDetails<DefaultResolverIncludeOptions>
) {
  const { type, sourceType } = details

  // Spreading a fragment on a concrete type stays on the same object, so its fields have to keep
  // filling the state they were spread into. Handing back a new one would send every include
  // found inside the fragment to an object nothing ever reads.
  if (!isRegisteredPolymorphicAbstractType(sourceType)) return details.state

  const state = unwrapAssociationIncludeFrame(details.state)
  const include: DefaultResolverIncludeOptions = { association: getAttributeByModelName(type) }

  state.include = state.include || []
  state.include.push(include)

  return include
}

function resolveIncludeOptionsFromLookahead(
  includeOptions: DefaultResolverIncludeOptions
): Required<Pick<DefaultResolverIncludeOptions, 'include'>> | undefined {
  const resolved = unwrapAssociationIncludeFrame(includeOptions)
  return isEmptyObject(resolved) || !resolved.include?.length
    ? undefined
    : (resolved as Required<Pick<DefaultResolverIncludeOptions, 'include'>>)
}

export function getQueryInclude(info: GraphQLResolveInfo, options?: GetQueryIncludeOptions) {
  const includeOptions: DefaultResolverIncludeOptions = {}
  const until = makeHandleUntilFindOptions(options?.context)

  lookahead({
    info,
    state: includeOptions,
    until,
    next: handleNextIncludeOptions,
    nextFragment: handleNextFragmentIncludeOptions,
  })

  return resolveIncludeOptionsFromLookahead(includeOptions)
}

function fieldsOfNamedType(type: GraphQLNamedType | undefined | null) {
  return type && 'getFields' in type ? type.getFields() : undefined
}

/**
 * Collect Sequelize includes from GraphQL selections while omitting Gene association-list
 * wrappers (`{ count, items }`). Those wrappers stay for Gene's paginated association-list
 * resolvers (default `limit: 10`).
 *
 * Selection-set counterpart of {@link stripAssociationListWrapperIncludes}, which
 * post-processes include trees in `defaultResolver`. Use this for custom `findOptions` /
 * singular lookups that merge lookahead includes before/without that strip path.
 *
 * Only the lookahead input is trimmed, so computed fields can still register dependencies
 * via `findOptions` hooks on non-list selections.
 *
 * TODO: Replace the AST trim with `lookahead` / `lookDeeper` once `next` can return
 * `{ state, descend: false }` to prune list-wrapper branches without a second walker.
 * 👉 Draft PR: https://github.com/accesimpot/graphql-lookahead/pull/160
 */
export function getQueryIncludeWithoutListSelections(info: GraphQLResolveInfo) {
  function trim(
    selectionSet: SelectionSetNode,
    parent: GraphQLNamedType | undefined | null
  ): SelectionSetNode {
    const fields = fieldsOfNamedType(parent)
    const selections = selectionSet.selections.flatMap<SelectionSetNode['selections'][number]>(
      selection => {
        if (selection.kind === 'InlineFragment') {
          const type = selection.typeCondition
            ? info.schema.getType(selection.typeCondition.name.value)
            : parent
          return [{ ...selection, selectionSet: trim(selection.selectionSet, type) }]
        }
        if (selection.kind !== 'Field' || !selection.selectionSet) return [selection]

        const field = fields?.[selection.name.value]
        if (!parent || !field) return [selection]

        if (isGeneAssociationListWrapperAssociation(parent.name, selection.name.value)) {
          return []
        }

        return [
          {
            ...selection,
            selectionSet: trim(selection.selectionSet, getNamedType(field.type)),
          },
        ]
      }
    )
    return { ...selectionSet, selections }
  }

  return getQueryInclude({
    ...info,
    fieldNodes: info.fieldNodes.map(field =>
      field.selectionSet
        ? { ...field, selectionSet: trim(field.selectionSet, getNamedType(info.returnType)) }
        : field
    ),
    fragments: Object.fromEntries(
      Object.entries(info.fragments).map(([name, fragment]) => [
        name,
        {
          ...fragment,
          selectionSet: trim(
            fragment.selectionSet,
            info.schema.getType(fragment.typeCondition.name.value)
          ),
        },
      ])
    ),
  })
}

export function getQueryIncludeOf(
  info: GraphQLResolveInfo,
  target:
    | ValidGraphqlType
    | ((details: UntilHandlerDetails<DefaultResolverIncludeOptions>) => boolean),
  options: { depth?: number; lookFromOperationRoot?: boolean } & GetQueryIncludeOptions = {}
) {
  const includeOptions: DefaultResolverIncludeOptions = {}
  const untilFindOptions = makeHandleUntilFindOptions(options.context)
  const isMatchingTarget: Exclude<typeof target, string> =
    typeof target === 'string' ? ({ type }) => type === target : target

  const until = (details: UntilHandlerDetails<DefaultResolverIncludeOptions>) => {
    if (!isMatchingTarget(details)) return false

    const { type, nextSelectionSet } = details
    if (!nextSelectionSet) return false

    lookDeeper({
      info,
      state: includeOptions,
      type,
      until: untilFindOptions,
      selectionSet: nextSelectionSet,

      next: handleNextIncludeOptions,
      nextFragment: handleNextFragmentIncludeOptions,
    })
    return true
  }

  const lookDeeperOptions = { info, depth: options.depth, until }

  if (options.lookFromOperationRoot) {
    lookDeeper({
      ...lookDeeperOptions,
      state: {},
      type: info.operation.operation === 'mutation' ? MUTATION_TYPE : QUERY_TYPE,
      selectionSet: info.operation.selectionSet,
    })
  } else {
    lookahead(lookDeeperOptions)
  }

  return resolveIncludeOptionsFromLookahead(includeOptions)
}

export function getFieldFindOptions(options: {
  args: { [arg: string]: unknown }
  isList: boolean
  omitAssociation?: boolean
  filterContext?: PopulateWhereOptionsContext
}) {
  return getFieldIncludeOptions(options)
}

export function getFieldIncludeOptions(options: {
  association?: string
  args: { [arg: string]: unknown }
  isList: boolean
  omitAssociation?: boolean
  /** Enables one-level-deep association predicates in `where` (see PLAN §2.7). */
  filterContext?: PopulateWhereOptionsContext
}) {
  const includeOptions: DefaultResolverIncludeOptions = {}
  if (options.association && !options.omitAssociation) {
    includeOptions.association = options.association
  }

  const where: GeneSequelizeWhereOptions = {}
  const deepIncludes: DefaultResolverIncludeOptions[] = []

  if (!options.isList) {
    if (options.association && !options.omitAssociation) return includeOptions

    if (typeof options.args.id === 'string') {
      includeOptions.where = where
      includeOptions.where.id = options.args.id
    }
  }

  if (isObject(options.args.where)) {
    includeOptions.where = where
    populateWhereOptions(
      options.args.where,
      where,
      options.filterContext ? { ...options.filterContext, includes: deepIncludes } : undefined
    )
  }

  if (deepIncludes.length) {
    includeOptions.include = includeOptions.include || []
    includeOptions.include.push(...deepIncludes)
  }

  if (isSafeArray(options.args.order)) {
    const orderOptions: OrderItem[] = []

    options.args.order.forEach(fieldOrderValue => {
      if (typeof fieldOrderValue !== 'string') return

      const [, field, orderValue] =
        fieldOrderValue.match(new RegExp(`^(.+)_(${QUERY_ORDER_VALUES.join('|')})$`)) || []
      if (field && orderValue) {
        orderOptions.push([field, orderValue])
      } else {
        throw new GraphQLError('Invalid order value.')
      }
    })
    includeOptions.order = orderOptions
  }

  if (options.isList) {
    if (options.omitAssociation) {
      const skip = typeof options.args.skip === 'number' ? options.args.skip : SKIP_ARG_DEFAULT
      const limit = typeof options.args.limit === 'number' ? options.args.limit : LIMIT_ARG_DEFAULT

      includeOptions.offset = skip
      includeOptions.limit = limit
    } else {
      if (typeof options.args.skip === 'number') includeOptions.offset = options.args.skip
      if (typeof options.args.limit === 'number') includeOptions.limit = options.args.limit
    }
  }

  return includeOptions
}
